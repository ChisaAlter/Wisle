// Zero-polling reactive hook & shared state for the Floating Right Task Deck,
// BotTaskDetailModal, BotLiveStrip, BotPendingJumpPill, and inline task cards.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives';
import {
  RPC_METHODS,
  botChangeConcerns,
  callBotRpc,
  type BotChatRow,
  type BotWorkerRow,
} from '../store/rpc';
import { botsStore, useBotsState } from '../store/bots-store';
import {
  notifyOptionalServicesChanged,
  readOptionalService,
  useOptionalServicesVersion,
} from '../store/ctx-service';

export const TASK_DECK_TOGGLE_EVENT = 'dsh:toggle-bot-task-deck';
export const TASK_DECK_OPEN_DETAIL_EVENT = 'dsh:open-bot-task-detail';
const PREFILL_CHAT_DRAFT_EVENT = 'dsh-bots:prefill-chat-draft';
const FLASH_CHAT_PANE_EVENT = 'dsh-bots:flash-chat-pane';

export type TaskCardStatus =
  | 'waiting_approval'
  | 'review_ready'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'needs_you'
  | 'interrupted';

export type StandingCardKind = 'schedule' | 'look-around' | 'webhook' | 'folder-watch';
export type StandingCardStatus = 'active' | 'paused' | 'ended' | 'tripped' | 'unarmed';

export interface SubagentCatalogEntryLike {
  readonly id: string;
  readonly label?: string;
  readonly name?: string;
  readonly mode?: 'one-shot' | 'continuable' | 'external' | 'unknown';
  readonly createdAt?: number;
}

export interface SubagentTimingLike {
  readonly settledMs: number;
  readonly active?: {
    readonly since: number;
    readonly through: number;
  };
  readonly lastTurnCompleted?: boolean;
  readonly lastTurnEndedAt?: number;
}

export interface TokenUsageLike {
  readonly uncachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
}

export interface TodoItemLike {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly activeForm?: string;
}

export interface SessionSummaryLike {
  readonly id: string;
  readonly parentId?: string;
  readonly parentSessionId?: string;
  readonly title?: string;
  readonly displayTitle?: string;
  readonly cwd?: string;
  readonly running?: boolean;
  readonly updatedAt?: number;
  readonly createdAt?: number;
  readonly formatStatus?: string;
  readonly projectionValues?: {
    readonly subagentCatalog?: readonly SubagentCatalogEntryLike[];
    readonly subagentTiming?: SubagentTimingLike;
    readonly tokenUsage?: TokenUsageLike;
    readonly todos?: readonly TodoItemLike[];
    readonly workingDirectory?: string;
  };
}

export interface SessionProjectionSnapshotLike {
  readonly state?: string;
  readonly error?: unknown;
  readonly values?: {
    readonly subagentCatalog?: readonly SubagentCatalogEntryLike[];
    readonly subagentTiming?: SubagentTimingLike;
    readonly tokenUsage?: TokenUsageLike;
    readonly todos?: readonly TodoItemLike[];
    readonly workingDirectory?: string;
  };
}

export interface SessionListSnapshotLike {
  readonly byId?: Readonly<Record<string, SessionSummaryLike | undefined>>;
  readonly projectionsBySession?: Readonly<Record<string, SessionProjectionSnapshotLike | undefined>>;
}

export interface SessionStatusEntryLike {
  readonly running?: boolean;
  readonly pendingInteraction?: {
    readonly kind?: string;
    readonly id?: string;
    readonly label?: string;
    readonly title?: string;
    readonly summary?: string;
    readonly requester?: {
      readonly sessionId?: string;
      readonly label?: string;
    };
  };
  readonly completionUnread?: boolean;
  readonly completionFailed?: boolean;
}

export interface SessionEventEntryLike {
  readonly seq?: number;
  readonly time?: number;
  readonly event?: {
    readonly seq?: number;
    readonly time?: number;
    readonly type?: string;
    readonly data?: Record<string, unknown>;
  };
}

export interface TaskDeckCtxLike {
  readonly sessions?: {
    readonly list?: {
      readonly getSnapshot?: () => SessionListSnapshotLike | undefined;
      readonly subscribe?: (listener: () => void) => () => void;
    };
    readonly binding?: (sessionId: string) => {
      readonly eventSource?: {
        readonly getSnapshot?: () => { readonly entries?: readonly SessionEventEntryLike[] };
      };
      readonly interrupt?: () => Promise<unknown> | void;
    } | undefined;
    readonly subagentAddress?: (sessionId: string) => {
      readonly parentSessionId: string;
      readonly childSessionId: string;
      readonly mode: 'one-shot' | 'continuable' | 'unknown';
    } | undefined;
    readonly refreshProjections?: (sessionId: string) => Promise<void> | void;
  };
  readonly uiSession?: {
    readonly sessionStatus?: {
      readonly getSnapshot?: () => ReadonlyMap<string, SessionStatusEntryLike> | undefined;
      readonly subscribe?: (listener: () => void) => () => void;
    };
  };
  readonly remote?: {
    readonly $on?: (event: string, listener: (...args: unknown[]) => void) => () => void;
    readonly subagents?: {
      readonly interruptByUser?: (childSessionId: string) => Promise<unknown>;
    };
    readonly session?: {
      readonly page?: (req: Record<string, unknown>) => Promise<unknown>;
    };
  };
  readonly get?: (service: string) => unknown;
}

export interface RunningTaskCard {
  readonly id: string;
  readonly botId: string;
  readonly parentSessionId: string | null;
  readonly childSessionId: string | null;
  readonly dispatchId: string | null;
  readonly callId: string | null;
  readonly title: string;
  readonly status: TaskCardStatus;
  readonly stepSummary: string | null;
  readonly workspaceLabel: string | null;
  readonly workspacePath: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly repoRoot: string | null;
  readonly reviewReady: boolean;
  readonly hasChanges: boolean;
  readonly startedAt: number | null;
  readonly settledMs: number;
  readonly activeSince: number | null;
  readonly endedAt: number | null;
  readonly updatedAt: number | null;
  readonly totalTokens: number | null;
  readonly kind: 'subagent' | 'execution' | 'remote-execution';
  readonly mode?: string;
  readonly waitingApproval: boolean;
  readonly approvalSummary: string | null;
  readonly errorMessage: string | null;
  readonly subagentCount: number;
}

export type RecentTaskCard = RunningTaskCard;

export interface StandingTaskLastRun {
  readonly at: number | null;
  readonly deliveredAt?: string | null;
  readonly scheduledAt?: string | null;
  readonly targetSessionId?: string | null;
  readonly sessionId?: string | null;
  readonly messageId?: string | null;
  readonly runId?: string | null;
  readonly ok?: boolean;
  readonly status: string;
  readonly summary?: string;
  readonly error?: string | null;
}

export interface StandingTaskCard {
  readonly id: string;
  readonly botId: string;
  readonly kind: StandingCardKind;
  readonly source: 'dsh-schedule' | 'look-around' | 'bot-automation';
  readonly sourceId: string;
  readonly title: string;
  readonly cadenceLabel: string;
  readonly cadence?: Record<string, unknown>;
  readonly enabled: boolean;
  readonly status: StandingCardStatus;
  readonly runningNow: boolean;
  readonly nextRunAt: number | null;
  readonly scheduledAt: string | null;
  readonly expectedUpdatedAt: string | null;
  readonly lastRun: StandingTaskLastRun | null;
  readonly promptPreview: string;
  readonly canRunNow: boolean;
  readonly canToggle: boolean;
  readonly canDelete: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface StandingHistoryEntry {
  readonly at: number | null;
  readonly scheduledAt?: string | null;
  readonly deliveredAt?: string | null;
  readonly finishedAt?: number | null;
  readonly targetSessionId?: string | null;
  readonly sessionId?: string | null;
  readonly messageId?: string | null;
  readonly runId?: string | null;
  readonly claimId?: string | null;
  readonly triggerKind?: string | null;
  readonly status: string;
  readonly ok?: boolean;
  readonly summary?: string;
  readonly error?: string | null;
  readonly prompt?: string;
  readonly coalescedCount?: number;
}

export interface StandingDetailData {
  readonly card: StandingTaskCard;
  readonly prompt: string;
  readonly workspace: {
    readonly projectId?: string | null;
    readonly path?: string | null;
    readonly name?: string | null;
  } | null;
  readonly safetyPolicy: {
    readonly mode: string;
    readonly approval: string;
    readonly originKind: string;
    readonly label: string;
    readonly description: string;
  } | null;
  readonly liveExecution: {
    readonly active: boolean;
    readonly targetSessionId: string | null;
    readonly startedAt: number | null;
    readonly matchedRunningSessionIds: readonly string[];
  };
  readonly history: readonly StandingHistoryEntry[];
  readonly historyMeta?: {
    readonly earlierRecordsUnavailable?: boolean;
    readonly earlierRecordsPruned?: boolean;
    readonly nextBefore?: string | null;
  };
  readonly lookAround?: Record<string, unknown>;
}

export interface SubagentLogEntry {
  readonly seq: number;
  readonly kind: 'assistant' | 'tool' | 'error' | 'status';
  readonly text: string;
  readonly time?: number;
  readonly toolName?: string;
}

export interface TaskDetailSubagent {
  readonly id: string;
  readonly parentSessionId: string | null;
  readonly name: string;
  readonly role: string;
  readonly status: TaskCardStatus;
  readonly stepSummary: string | null;
  readonly startedAt: number | null;
  readonly settledMs: number;
  readonly activeSince: number | null;
  readonly endedAt: number | null;
  readonly totalTokens: number | null;
  readonly canStop: boolean;
  readonly logs: readonly SubagentLogEntry[];
}

export interface TaskDetailToolActivity {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly status: 'running' | 'ok' | 'error' | 'stopped';
  readonly time?: number;
}

export interface TaskDetailBriefStep {
  readonly seq?: number;
  readonly state?: string;
  readonly summary: string;
  readonly outcome?: string;
  readonly acceptedAt?: number;
}

export interface TaskDetailWorktreeInfo {
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly repoRoot: string | null;
  readonly baseRef: string | null;
  readonly exists: boolean;
  readonly hasChanges: boolean;
  readonly reviewReady: boolean;
  readonly status: string | null;
  readonly changedFilesCount: number;
  readonly expectedTargetOid: string | null;
  readonly expectedSourceTreeOid: string | null;
}

export interface TaskDetailData {
  readonly taskId: string;
  readonly botId: string;
  readonly kind: 'subagent' | 'execution' | 'remote-execution';
  readonly status: TaskCardStatus;
  readonly title: string;
  readonly prompt: string | null;
  readonly workspaceLabel: string | null;
  readonly workspacePath: string | null;
  readonly branch: string | null;
  readonly worktree: TaskDetailWorktreeInfo | null;
  readonly startedAt: number | null;
  readonly settledMs: number;
  readonly activeSince: number | null;
  readonly endedAt: number | null;
  readonly totalTokens: number | null;
  readonly waitingApproval: boolean;
  readonly approvalSummary: string | null;
  readonly todos: readonly TodoItemLike[];
  readonly subagents: readonly TaskDetailSubagent[];
  readonly recentTools: readonly TaskDetailToolActivity[];
  readonly briefSteps: readonly TaskDetailBriefStep[];
  readonly inlineAnchor: {
    readonly callId: string | null;
    readonly parentSessionId: string | null;
    readonly sessionId: string | null;
  };
  readonly dispatchId: string | null;
  readonly childSessionId: string | null;
  readonly errorMessage: string | null;
}

export interface TaskDeckWorkDiffFile {
  readonly path: string;
  readonly status?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface TaskDeckWorkDiffResult {
  readonly ok: boolean;
  readonly botId?: string | null;
  readonly taskId?: string | null;
  readonly dispatchId?: string | null;
  readonly repoRoot?: string | null;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly branchName?: string | null;
  readonly baseRef?: string | null;
  readonly targetRef?: string | null;
  readonly targetOid?: string | null;
  readonly treeOid?: string | null;
  readonly candidateOid?: string | null;
  readonly expectedTargetOid?: string | null;
  readonly expectedSourceTreeOid?: string | null;
  readonly hasChanges?: boolean;
  readonly reviewReady?: boolean;
  readonly files?: ReadonlyArray<string | TaskDeckWorkDiffFile>;
  readonly diff?: string;
  readonly mergePreview?: {
    readonly clean?: boolean;
    readonly conflictFiles?: readonly string[];
    readonly conflicts?: readonly string[];
    readonly summary?: string;
  } | string | null;
}

export type TaskDetailTarget =
  | {
      readonly kind: 'task';
      readonly taskId: string;
      readonly botId: string;
      readonly sessionId?: string | null;
      readonly initialCard?: RunningTaskCard;
    }
  | {
      readonly kind: 'standing';
      readonly cardId: string;
      readonly botId: string;
      readonly initialCard?: StandingTaskCard;
    };

export interface CreateStandingTaskInput {
  readonly title: string;
  readonly prompt: string;
  readonly cadencePreset: 'hourly' | 'daily-9' | 'weekdays-9' | 'weekly-mon' | 'custom-cron';
  readonly cron?: string;
  readonly workspaceId?: string;
  readonly workspacePath?: string;
}

export interface BotTaskDeckSnapshot {
  readonly botId: string;
  readonly homeSessionId: string;
  readonly running: readonly RunningTaskCard[];
  readonly standing: readonly StandingTaskCard[];
  readonly recent: readonly RecentTaskCard[];
  readonly attentionCount: number;
  readonly runningCount: number;
  readonly waitingApprovalCount: number;
  readonly reviewReadyCount: number;
  readonly standingLoading: boolean;
  readonly standingError: string | null;
  readonly loaded: boolean;
  readonly lastUpdatedAt: number;
}

export interface BotTaskDeckActions {
  readonly refreshStanding: () => Promise<void>;
  readonly toggleStanding: (card: StandingTaskCard, enabled: boolean) => Promise<void>;
  readonly runStandingNow: (card: StandingTaskCard) => Promise<void>;
  readonly createStanding: (input: CreateStandingTaskInput) => Promise<StandingTaskCard>;
  readonly deleteStanding: (card: StandingTaskCard) => Promise<void>;
  readonly stopTask: (
    taskId: string,
    opts?: { dispatchId?: string | null; childSessionId?: string | null },
  ) => Promise<void>;
  readonly fetchTaskDetail: (
    taskId: string,
    opts?: { parentSessionId?: string | null; worktreePath?: string | null; initialCard?: RunningTaskCard },
  ) => Promise<TaskDetailData>;
  readonly fetchStandingDetail: (cardId: string) => Promise<StandingDetailData>;
  readonly inspectWorkDiff: (params: Record<string, unknown>) => Promise<TaskDeckWorkDiffResult>;
  readonly mergeWork: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly discardWork: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly jumpToChatAnchor: (anchor: {
    callId?: string | null;
    sessionId?: string | null;
    focusApproval?: boolean;
    focusReview?: boolean;
  }) => void;
  readonly prefillChatAdjust: (promptText: string) => void;
}

export interface UseBotTaskDeckResult {
  readonly snapshot: BotTaskDeckSnapshot;
  readonly actions: BotTaskDeckActions;
  readonly openDetail: (target: TaskDetailTarget) => void;
  readonly closeDetail: () => void;
  readonly detailTarget: TaskDetailTarget | null;
  readonly refresh: () => Promise<void>;
}

// ---- Optional shared client context registry ----

let sharedClientCtx: TaskDeckCtxLike | null = null;

export function setTaskDeckClientContext(ctx: TaskDeckCtxLike | null): void {
  if (sharedClientCtx === ctx) return;
  sharedClientCtx = ctx;
  notifyOptionalServicesChanged();
}

export function getTaskDeckClientContext(): TaskDeckCtxLike | null {
  return sharedClientCtx;
}

// ---- Modal Layer Safety Helpers ----

export function isForegroundModalOpen(): boolean {
  if (typeof document === 'undefined') return false;
  const fgFn = (UiPrimitives as Record<string, unknown>).foregroundModalSurfaces;
  if (typeof fgFn === 'function') {
    try {
      const surfaces = (fgFn as (doc: Document) => HTMLElement[])(document);
      if (Array.isArray(surfaces) && surfaces.some((el) => el.matches?.('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'))) {
        return true;
      }
    } catch {
      // Fallback to DOM check below.
    }
  }
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
  for (const dialog of dialogs) {
    if (dialog.closest('[aria-hidden="true"], [inert], [hidden]') === null) {
      return true;
    }
  }
  return false;
}

export function isElementBehindModal(element: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const behindFn = (UiPrimitives as Record<string, unknown>).isBehindModal;
  if (element && typeof behindFn === 'function') {
    try {
      if ((behindFn as (el: HTMLElement | null) => boolean)(element)) {
        return true;
      }
    } catch {
      // Fall through to foreground modal check.
    }
  }
  return isForegroundModalOpen();
}

// ---- Shared Task Deck Open State (single window event listener, per-session) ----

const deckOpenBySession = new Map<string, boolean>();
const deckOpenListeners = new Set<() => void>();
let deckToggleWindowBound = false;

function notifyDeckOpenListeners(): void {
  for (const listener of [...deckOpenListeners]) {
    try {
      listener();
    } catch {
      // Listener isolation.
    }
  }
}

function resolveSessionIdForToggleEvent(detail?: {
  open?: boolean;
  sessionId?: string | null;
  botId?: string | null;
}): string | null {
  if (detail?.sessionId && typeof detail.sessionId === 'string' && detail.sessionId.trim()) {
    return detail.sessionId.trim();
  }
  const state = botsStore.getState();
  if (detail?.botId && typeof detail.botId === 'string' && detail.botId.trim()) {
    const bot = state.bots.find((entry) => entry.id === detail.botId);
    const sid = bot?.chatSessionId ?? bot?.homeSessionId ?? state.activeSessionId;
    if (sid) return sid;
  }
  if (state.activeSessionId) return state.activeSessionId;
  if (state.activeBotId) {
    const bot = state.bots.find((entry) => entry.id === state.activeBotId);
    return bot?.chatSessionId ?? bot?.homeSessionId ?? null;
  }
  return null;
}

function setDeckOpenForSession(sessionId: string, next: boolean): void {
  if (!sessionId) return;
  const prev = deckOpenBySession.get(sessionId) === true;
  if (prev === next) return;
  if (next) deckOpenBySession.set(sessionId, true);
  else deckOpenBySession.delete(sessionId);
  notifyDeckOpenListeners();
}

function handleWindowToggleEvent(event: Event): void {
  const detail = (event as CustomEvent<{
    open?: boolean;
    sessionId?: string | null;
    botId?: string | null;
    force?: boolean;
  }>)?.detail;
  const targetSessionId = resolveSessionIdForToggleEvent(detail);
  if (!targetSessionId) return;
  if (detail && detail.open === false) {
    setDeckOpenForSession(targetSessionId, false);
    return;
  }
  if (!detail?.force && isForegroundModalOpen()) {
    return;
  }
  const current = deckOpenBySession.get(targetSessionId) === true;
  const next = typeof detail?.open === 'boolean' ? detail.open : !current;
  setDeckOpenForSession(targetSessionId, next);
}

function ensureDeckToggleWindowListener(): void {
  if (deckToggleWindowBound || typeof window === 'undefined') return;
  deckToggleWindowBound = true;
  window.addEventListener(TASK_DECK_TOGGLE_EVENT, handleWindowToggleEvent);
}

function maybeReleaseDeckToggleWindowListener(): void {
  if (!deckToggleWindowBound || deckOpenListeners.size > 0 || typeof window === 'undefined') return;
  deckToggleWindowBound = false;
  window.removeEventListener(TASK_DECK_TOGGLE_EVENT, handleWindowToggleEvent);
}

export function dispatchToggleBotTaskDeck(detail?: {
  open?: boolean;
  sessionId?: string | null;
  botId?: string | null;
}): void {
  if (typeof window === 'undefined') {
    const sid = resolveSessionIdForToggleEvent(detail);
    if (!sid) return;
    const current = deckOpenBySession.get(sid) === true;
    setDeckOpenForSession(sid, typeof detail?.open === 'boolean' ? detail.open : !current);
    return;
  }
  window.dispatchEvent(new CustomEvent(TASK_DECK_TOGGLE_EVENT, { detail }));
}

export function dispatchOpenBotTaskDetail(target: TaskDetailTarget): void {
  setDetailTargetForBot(target.botId, target);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TASK_DECK_OPEN_DETAIL_EVENT, { detail: target }));
  }
}

export function taskDeckPanelElementId(sessionId: string): string {
  return `dsh-bot-task-deck-${sessionId}`;
}

export function taskDeckToggleElementId(sessionId: string): string {
  return `dsh-bot-task-deck-toggle-${sessionId}`;
}

export interface TaskDeckOpenState {
  readonly open: boolean;
  readonly setOpen: (next: boolean) => void;
  readonly toggle: () => void;
  readonly close: () => void;
}

export function useTaskDeckOpenState(sessionId: string): TaskDeckOpenState {
  const subscribe = useCallback((listener: () => void) => {
    deckOpenListeners.add(listener);
    ensureDeckToggleWindowListener();
    return () => {
      deckOpenListeners.delete(listener);
      maybeReleaseDeckToggleWindowListener();
    };
  }, []);

  const open = useSyncExternalStore(
    subscribe,
    () => (sessionId ? deckOpenBySession.get(sessionId) === true : false),
    () => false,
  );

  const setOpen = useCallback(
    (next: boolean) => {
      if (!sessionId) return;
      if (next && isForegroundModalOpen()) return;
      setDeckOpenForSession(sessionId, next);
    },
    [sessionId],
  );

  const toggle = useCallback(() => {
    if (!sessionId) return;
    const current = deckOpenBySession.get(sessionId) === true;
    if (!current && isForegroundModalOpen()) return;
    setDeckOpenForSession(sessionId, !current);
  }, [sessionId]);

  const close = useCallback(() => {
    if (!sessionId) return;
    setDeckOpenForSession(sessionId, false);
  }, [sessionId]);

  return useMemo(() => ({ open, setOpen, toggle, close }), [open, setOpen, toggle, close]);
}

// ---- Shared Detail Target Store (per botId) ----

const detailTargetByBot = new Map<string, TaskDetailTarget | null>();
const detailTargetListeners = new Set<() => void>();

function notifyDetailTargetListeners(): void {
  for (const listener of [...detailTargetListeners]) {
    try {
      listener();
    } catch {
      // Listener isolation.
    }
  }
}

function setDetailTargetForBot(botId: string, target: TaskDetailTarget | null): void {
  if (!botId) return;
  const prev = detailTargetByBot.get(botId) ?? null;
  if (prev === target) return;
  if (target) detailTargetByBot.set(botId, target);
  else detailTargetByBot.delete(botId);
  notifyDetailTargetListeners();
}

// ---- Shared Standing Tasks Cache Store (zero-polling, deduplicated across hook consumers) ----

interface StandingBotCacheEntry {
  items: readonly StandingTaskCard[];
  loading: boolean;
  error: string | null;
  loaded: boolean;
  lastUpdatedAt: number;
  inflight: Promise<void> | null;
}

const EMPTY_STANDING_ENTRY: StandingBotCacheEntry = Object.freeze({
  items: Object.freeze([]),
  loading: false,
  error: null,
  loaded: false,
  lastUpdatedAt: 0,
  inflight: null,
});

const standingCacheByBot = new Map<string, StandingBotCacheEntry>();
const standingCacheListeners = new Set<() => void>();

function notifyStandingListeners(): void {
  for (const listener of [...standingCacheListeners]) {
    try {
      listener();
    } catch {
      // Listener isolation.
    }
  }
}

function getStandingCacheEntry(botId: string): StandingBotCacheEntry {
  if (!botId) return EMPTY_STANDING_ENTRY;
  return standingCacheByBot.get(botId) ?? EMPTY_STANDING_ENTRY;
}

function updateStandingCache(botId: string, patch: Partial<StandingBotCacheEntry>): void {
  const prev = standingCacheByBot.get(botId) ?? { ...EMPTY_STANDING_ENTRY };
  standingCacheByBot.set(botId, { ...prev, ...patch });
  notifyStandingListeners();
}

async function loadStandingTasksForBot(botId: string, opts?: { silent?: boolean }): Promise<void> {
  if (!botId) return;
  const existing = standingCacheByBot.get(botId);
  if (existing?.inflight) return existing.inflight;
  if (!opts?.silent) {
    updateStandingCache(botId, { loading: true, error: null });
  }
  const req = callBotRpc<{ items?: StandingTaskCard[] } | null>(
    RPC_METHODS.TASK_DECK_STANDING_LIST,
    { botId },
  )
    .then((res) => {
      const items = Array.isArray(res?.items) ? res.items : [];
      updateStandingCache(botId, {
        items,
        loading: false,
        error: null,
        loaded: true,
        lastUpdatedAt: Date.now(),
        inflight: null,
      });
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      updateStandingCache(botId, {
        loading: false,
        error: message,
        loaded: true,
        inflight: null,
      });
    });
  updateStandingCache(botId, { inflight: req });
  return req;
}

// ---- Data Normalization Helpers ----

function basenameOfPath(rawPath: string | null | undefined): string | null {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const cleaned = rawPath.replace(/[/\\]+$/u, '');
  if (!cleaned) return null;
  const parts = cleaned.split(/[/\\]/u);
  return parts[parts.length - 1] || cleaned;
}

function tokenTotalOf(usage: TokenUsageLike | undefined): number | null {
  if (!usage || typeof usage !== 'object') return null;
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  const parts = [
    usage.uncachedInputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
  ];
  if (!parts.some((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  return parts.reduce<number>((sum, n) => sum + (typeof n === 'number' && Number.isFinite(n) ? n : 0), 0);
}

function normalizeTaskStatusFromWorker(state: BotWorkerRow['state'] | string | undefined): TaskCardStatus {
  switch (state) {
    case 'needs-you':
      return 'waiting_approval';
    case 'queued':
    case 'preparing':
    case 'verifying':
    case 'running':
    case 'working':
      return 'running';
    case 'failed':
      return 'failed';
    case 'unreachable':
      return 'interrupted';
    case 'parked':
    case 'sleeping':
      return 'stopped';
    case 'done':
    default:
      return 'completed';
  }
}

function normalizeBackendTaskStatus(raw: string | null | undefined, reviewReady: boolean, waitingApproval: boolean): TaskCardStatus {
  if (waitingApproval) return 'waiting_approval';
  const s = String(raw ?? '').toLowerCase();
  if (s === 'running' || s === 'working' || s === 'queued' || s === 'preparing' || s === 'verifying' || s === 'active') {
    return 'running';
  }
  if (s === 'needs-you' || s === 'waiting_approval' || s === 'pending_approval') return 'waiting_approval';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'stopped' || s === 'aborted' || s === 'interrupted' || s === 'cancelled' || s === 'canceled') return 'stopped';
  if (reviewReady) return 'review_ready';
  return 'completed';
}

function extractCadenceSpec(input: CreateStandingTaskInput): Record<string, unknown> {
  switch (input.cadencePreset) {
    case 'hourly':
      return { everySeconds: 3600 };
    case 'daily-9':
      return { cron: '0 9 * * *' };
    case 'weekdays-9':
      return { cron: '0 9 * * 1-5' };
    case 'weekly-mon':
      return { cron: '0 9 * * 1' };
    case 'custom-cron':
      return { cron: (input.cron ?? '').trim() };
  }
}

function extractTextFromContentBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      pieces.push(part);
    } else if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>;
      if (typeof rec.text === 'string') pieces.push(rec.text);
      else if (typeof rec.content === 'string') pieces.push(rec.content);
    }
  }
  return pieces.join('\n').trim();
}

type SubagentAddressMode = 'one-shot' | 'continuable' | 'unknown';

type SessionPageAddress =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'subagent';
      readonly parentSessionId: string;
      readonly childSessionId: string;
      readonly mode: SubagentAddressMode;
    };

function normalizeSubagentMode(raw: unknown): SubagentAddressMode | null {
  if (raw === 'one-shot' || raw === 'continuable' || raw === 'unknown') {
    return raw;
  }
  return null;
}

function extractLogsAndToolsFromEvents(entries: readonly SessionEventEntryLike[] | undefined): {
  logs: SubagentLogEntry[];
  tools: TaskDetailToolActivity[];
  latestStep: string | null;
} {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { logs: [], tools: [], latestStep: null };
  }
  const logs: SubagentLogEntry[] = [];
  const toolsById = new Map<string, TaskDetailToolActivity>();
  let latestStep: string | null = null;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const ev = entry?.event;
    if (!ev || typeof ev.type !== 'string') continue;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    const seq = typeof entry.seq === 'number'
      ? entry.seq
      : (typeof ev.seq === 'number' ? ev.seq : i + 1);
    const time = typeof entry.time === 'number'
      ? entry.time
      : (typeof ev.time === 'number' ? ev.time : undefined);

    if (ev.type === 'assistant/message') {
      const msgObj = data.message && typeof data.message === 'object'
        ? (data.message as Record<string, unknown>)
        : null;
      const text = extractTextFromContentBlocks(data.content ?? msgObj?.content ?? data.blocks ?? data.text);
      if (text) {
        logs.push({ seq, kind: 'assistant', text, time });
        latestStep = text.split('\n')[0]?.slice(0, 120) ?? latestStep;
      }
    } else if (ev.type === 'tool/call' || ev.type === 'tool/start') {
      const callId = String(data.callId ?? data.id ?? `tool-${seq}`);
      const name = String(data.toolName ?? data.name ?? 'tool');
      const argsRaw = typeof data.argsRaw === 'string'
        ? data.argsRaw
        : (typeof data.arguments === 'string' ? data.arguments : null);
      const argsObj = data.args && typeof data.args === 'object'
        ? data.args
        : (data.arguments && typeof data.arguments === 'object' ? data.arguments : null);
      const argsSummary = argsRaw
        ? argsRaw.slice(0, 160)
        : (argsObj ? JSON.stringify(argsObj).slice(0, 160) : '');
      const toolRow: TaskDetailToolActivity = {
        id: callId,
        name,
        summary: argsSummary || name,
        status: 'running',
        time,
      };
      toolsById.set(callId, toolRow);
      logs.push({ seq, kind: 'tool', toolName: name, text: `${name}${argsSummary ? ` · ${argsSummary}` : ''}`, time });
      latestStep = `${name}${argsSummary ? `: ${argsSummary.slice(0, 80)}` : ''}`;
    } else if (ev.type === 'tool/result') {
      const msgObj = data.message && typeof data.message === 'object'
        ? (data.message as Record<string, unknown>)
        : null;
      const msgSource = msgObj?.source && typeof msgObj.source === 'object'
        ? (msgObj.source as Record<string, unknown>)
        : null;
      const callId = String(data.callId ?? data.id ?? msgObj?.toolCallId ?? msgSource?.callId ?? `tool-${seq}`);
      const existing = toolsById.get(callId);
      const name = String(data.toolName ?? data.name ?? existing?.name ?? 'tool');
      const isErr = Boolean(data.isError || data.error || msgObj?.isError);
      const interrupted = (data.error as Record<string, unknown> | undefined)?.code === 'interrupted';
      const status: TaskDetailToolActivity['status'] = interrupted ? 'stopped' : (isErr ? 'error' : 'ok');
      const outText = extractTextFromContentBlocks(data.result ?? data.content ?? msgObj?.content ?? data.output);
      toolsById.set(callId, {
        id: callId,
        name,
        summary: existing?.summary || outText.slice(0, 160) || name,
        status,
        time,
      });
      if (isErr && outText) {
        logs.push({ seq, kind: 'error', toolName: name, text: `${name}: ${outText}`, time });
      }
    } else if (ev.type === 'turn/error' || ev.type === 'error') {
      const msg = String(data.message ?? data.error ?? 'Error');
      logs.push({ seq, kind: 'error', text: msg, time });
    }
  }

  return {
    logs: logs.slice(-60),
    tools: [...toolsById.values()].slice(-20),
    latestStep,
  };
}

function deriveTasksFromSources(params: {
  botId: string;
  homeSessionId: string;
  sessionList: SessionListSnapshotLike | undefined;
  statusMap: ReadonlyMap<string, SessionStatusEntryLike> | undefined;
  chats: readonly BotChatRow[];
}): { running: RunningTaskCard[]; recent: RecentTaskCard[] } {
  const { botId, homeSessionId, sessionList, statusMap, chats } = params;
  const byId = sessionList?.byId ?? {};
  const projections = sessionList?.projectionsBySession ?? {};
  const tasksById = new Map<string, RunningTaskCard>();

  const rootSessionIds = new Set<string>();
  if (homeSessionId) rootSessionIds.add(homeSessionId);
  for (const chat of chats) {
    if (chat.sessionId) rootSessionIds.add(chat.sessionId);
  }

  // 1. Project Harness native subagents from `subagentCatalog` + `byId` lineage
  const visited = new Set<string>(rootSessionIds);
  const directChildrenCount = (parentId: string): number => {
    const cat = projections[parentId]?.values?.subagentCatalog ?? byId[parentId]?.projectionValues?.subagentCatalog;
    return Array.isArray(cat) ? cat.length : 0;
  };

  for (const parentSid of rootSessionIds) {
    const catalog = projections[parentSid]?.values?.subagentCatalog
      ?? byId[parentSid]?.projectionValues?.subagentCatalog
      ?? [];
    const candidates: Array<{
      id: string;
      label?: string;
      name?: string;
      mode?: string;
      createdAt?: number;
    }> = [];
    const seenInParent = new Set<string>();

    for (const entry of catalog) {
      if (!entry?.id || visited.has(entry.id)) continue;
      seenInParent.add(entry.id);
      candidates.push(entry);
    }
    for (const row of Object.values(byId)) {
      if (!row?.id || seenInParent.has(row.id) || visited.has(row.id)) continue;
      if (row.parentId === parentSid || row.parentSessionId === parentSid) {
        seenInParent.add(row.id);
        candidates.push({
          id: row.id,
          label: row.displayTitle ?? row.title,
          createdAt: row.createdAt,
        });
      }
    }

    for (const entry of candidates) {
      visited.add(entry.id);
      const summary = byId[entry.id];
      const liveStatus = statusMap?.get(entry.id);
      const timing = summary?.projectionValues?.subagentTiming
        ?? projections[entry.id]?.values?.subagentTiming;
      const usage = summary?.projectionValues?.tokenUsage
        ?? projections[entry.id]?.values?.tokenUsage;
      const cwd = projections[entry.id]?.values?.workingDirectory
        ?? summary?.projectionValues?.workingDirectory
        ?? summary?.cwd
        ?? null;
      const isRunning = liveStatus?.running ?? summary?.running ?? false;
      const pending = liveStatus?.pendingInteraction;
      // Delegated approvals are registered against the PARENT session scope,
      // not the child's: the parent's pendingInteraction carries the child in
      // `requester.sessionId`. Attribute it back so the worker counts as
      // waiting_approval (and the strip reads 待审批 instead of 运行中).
      const parentPending = parentSid ? statusMap?.get(parentSid)?.pendingInteraction : undefined;
      const delegatedPending = parentPending?.requester?.sessionId === entry.id ? parentPending : undefined;
      const effectivePending = pending ?? delegatedPending;
      const waitingApproval = Boolean(effectivePending);
      const approvalSummary = effectivePending
        ? String(effectivePending.summary ?? effectivePending.title ?? effectivePending.label ?? effectivePending.kind ?? '')
        : null;
      const completionFailed = Boolean(liveStatus?.completionFailed);

      let status: TaskCardStatus;
      if (waitingApproval) {
        status = 'waiting_approval';
      } else if (isRunning) {
        status = 'running';
      } else if (completionFailed) {
        status = 'failed';
      } else if (timing?.lastTurnCompleted === true) {
        status = 'completed';
      } else if (timing && timing.lastTurnCompleted === false && timing.lastTurnEndedAt) {
        status = 'stopped';
      } else {
        status = 'completed';
      }

      const title = entry.label?.trim()
        || summary?.displayTitle?.trim()
        || summary?.title?.trim()
        || entry.name?.trim()
        || entry.id;

      tasksById.set(entry.id, {
        id: entry.id,
        botId,
        parentSessionId: parentSid,
        childSessionId: entry.id,
        dispatchId: null,
        callId: null,
        title,
        status,
        stepSummary: approvalSummary,
        workspaceLabel: basenameOfPath(cwd),
        workspacePath: cwd,
        branch: null,
        worktreePath: cwd && (cwd.includes('/.agents/worktrees/') || cwd.includes('/.agent-worktrees/')) ? cwd : null,
        repoRoot: null,
        reviewReady: false,
        hasChanges: false,
        startedAt: timing?.active?.since ?? entry.createdAt ?? summary?.createdAt ?? null,
        settledMs: timing?.settledMs ?? 0,
        activeSince: isRunning ? (timing?.active?.since ?? entry.createdAt ?? summary?.updatedAt ?? Date.now()) : null,
        endedAt: !isRunning ? (timing?.lastTurnEndedAt ?? summary?.updatedAt ?? null) : null,
        updatedAt: summary?.updatedAt ?? timing?.lastTurnEndedAt ?? entry.createdAt ?? null,
        totalTokens: tokenTotalOf(usage),
        kind: 'subagent',
        mode: entry.mode,
        waitingApproval,
        approvalSummary,
        errorMessage: completionFailed ? 'Task failed' : null,
        subagentCount: directChildrenCount(entry.id),
      });
    }
  }

  // 2. Merge remote/ACP/cloud workers from `botsStore.chatsByBot[botId]`
  for (const chat of chats) {
    const pools: Array<{ rows?: BotWorkerRow[]; isFinished: boolean }> = [
      { rows: chat.running, isFinished: false },
      { rows: chat.finished, isFinished: true },
    ];
    for (const pool of pools) {
      if (!Array.isArray(pool.rows)) continue;
      for (const worker of pool.rows) {
        const wid = worker.sessionId || worker.dispatchId || worker.id;
        if (!wid) continue;
        const workerTitle = worker.title?.trim() || worker.label?.trim() || '';
        const workerStartedAt = typeof worker.startedAt === 'number' && Number.isFinite(worker.startedAt)
          ? worker.startedAt
          : (typeof worker.createdAt === 'number' && Number.isFinite(worker.createdAt) ? worker.createdAt : null);
        const workerEndedAt = typeof worker.settledAt === 'number' && Number.isFinite(worker.settledAt)
          ? worker.settledAt
          : (typeof worker.closedAt === 'number' && Number.isFinite(worker.closedAt) ? worker.closedAt : null);
        const workerUpdatedAt = typeof worker.updatedAt === 'number' && Number.isFinite(worker.updatedAt)
          ? worker.updatedAt
          : (workerEndedAt ?? workerStartedAt);
        const workerWorkspacePath = worker.repoRoot ?? worker.workspaceId ?? null;
        const existing = tasksById.get(wid);
        // Delegated approvals are registered against the PARENT session scope:
        // the parent's pendingInteraction carries the child in
        // `requester.sessionId`. A live worker waiting on one counts as
        // waiting_approval even though its durable state stays 'working'.
        const workerPending = worker.sessionId ? statusMap?.get(worker.sessionId)?.pendingInteraction : undefined;
        const workerParentPending = worker.sessionId && (worker.parentSessionId || chat.sessionId)
          ? statusMap?.get(worker.parentSessionId || chat.sessionId)?.pendingInteraction
          : undefined;
        const workerDelegatedPending = workerParentPending?.requester?.sessionId === worker.sessionId
          ? workerParentPending
          : undefined;
        const workerWaitingApproval = Boolean(workerPending ?? workerDelegatedPending)
          && (worker.state === 'working' || worker.state === 'running' || worker.state === 'needs-you');
        const derivedStatus = workerWaitingApproval
          ? 'waiting_approval'
          : normalizeTaskStatusFromWorker(worker.state);
        if (existing) {
          const betterTitle = workerTitle && existing.title === existing.id ? workerTitle : existing.title;
          const mergedStartedAt = existing.startedAt ?? workerStartedAt;
          tasksById.set(wid, {
            ...existing,
            title: betterTitle,
            stepSummary: existing.stepSummary ?? worker.statusText ?? null,
            dispatchId: existing.dispatchId ?? worker.dispatchId ?? worker.id ?? null,
            workspacePath: existing.workspacePath ?? workerWorkspacePath,
            workspaceLabel: existing.workspaceLabel ?? basenameOfPath(workerWorkspacePath),
            branch: existing.branch ?? worker.branch ?? null,
            worktreePath: existing.worktreePath ?? worker.worktreePath ?? null,
            repoRoot: existing.repoRoot ?? worker.repoRoot ?? null,
            startedAt: mergedStartedAt,
            activeSince: existing.activeSince ?? (existing.status === 'running' || existing.status === 'waiting_approval' ? mergedStartedAt : null),
          });
          continue;
        }
        const status: TaskCardStatus = pool.isFinished && derivedStatus === 'running' ? 'completed' : derivedStatus;
        const isWorkerLive = status === 'running' || status === 'waiting_approval';
        tasksById.set(wid, {
          id: wid,
          botId,
          parentSessionId: chat.sessionId || homeSessionId || null,
          childSessionId: worker.sessionId ?? null,
          dispatchId: worker.dispatchId ?? worker.id ?? null,
          callId: null,
          title: workerTitle || wid,
          status,
          stepSummary: worker.statusText ?? worker.parkedReason ?? null,
          workspaceLabel: basenameOfPath(workerWorkspacePath),
          workspacePath: workerWorkspacePath,
          branch: worker.branch ?? null,
          worktreePath: worker.worktreePath ?? null,
          repoRoot: worker.repoRoot ?? null,
          reviewReady: false,
          hasChanges: false,
          startedAt: workerStartedAt,
          settledMs: workerStartedAt && workerEndedAt ? Math.max(0, workerEndedAt - workerStartedAt) : 0,
          activeSince: isWorkerLive ? (workerStartedAt ?? workerUpdatedAt ?? Date.now()) : null,
          endedAt: workerEndedAt,
          updatedAt: workerUpdatedAt,
          totalTokens: null,
          kind: 'remote-execution',
          waitingApproval: status === 'waiting_approval',
          approvalSummary: status === 'waiting_approval' ? (worker.statusText ?? null) : null,
          errorMessage: status === 'failed' ? (worker.statusText ?? 'Execution failed') : null,
          subagentCount: 0,
        });
      }
    }
  }

  // 3. Partition into active (`running`, `waiting_approval`) vs recent (`review_ready`, `completed`, `failed`, `stopped`)
  const priorityOf = (status: TaskCardStatus): number => {
    switch (status) {
      case 'waiting_approval': return 0;
      case 'review_ready': return 1;
      case 'running': return 2;
      case 'failed': return 3;
      case 'stopped': return 4;
      case 'completed': return 5;
    }
  };

  const running: RunningTaskCard[] = [];
  const recent: RecentTaskCard[] = [];
  for (const task of tasksById.values()) {
    if (task.status === 'running' || task.status === 'waiting_approval' || task.status === 'review_ready') {
      running.push(task);
    } else {
      recent.push(task);
    }
  }

  const sortCards = (a: RunningTaskCard, b: RunningTaskCard): number => {
    const pDiff = priorityOf(a.status) - priorityOf(b.status);
    if (pDiff !== 0) return pDiff;
    return (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0);
  };

  running.sort(sortCards);
  recent.sort(sortCards);

  return { running, recent: recent.slice(0, 20) };
}

export interface ExternalSnapshotSource<T> {
  readonly getSnapshot?: () => T | undefined;
  readonly subscribe?: (listener: () => void) => () => void;
}

/**
 * Safe wrapper over React 18 `useSyncExternalStore` that caches the latest
 * snapshot per `source` reference and only refreshes it when `source` identity
 * changes or `source.subscribe` fires. Prevents infinite re-render loops when
 * test harnesses or thin adapters return fresh object literals from `getSnapshot()`.
 */
export function useCachedExternalSnapshot<T>(
  source: ExternalSnapshotSource<T> | null | undefined,
): T | undefined {
  const cacheRef = useRef<{
    source: ExternalSnapshotSource<T> | null | undefined;
    initialized: boolean;
    value: T | undefined;
  }>({ source: undefined, initialized: false, value: undefined });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!source || typeof source.subscribe !== 'function') {
        return () => {};
      }
      return source.subscribe(() => {
        cacheRef.current = {
          source,
          initialized: true,
          value: typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined,
        };
        onStoreChange();
      });
    },
    [source],
  );

  const getSnapshot = useCallback((): T | undefined => {
    if (!source || typeof source.getSnapshot !== 'function') {
      return undefined;
    }
    if (cacheRef.current.source !== source || !cacheRef.current.initialized) {
      cacheRef.current = {
        source,
        initialized: true,
        value: source.getSnapshot(),
      };
    }
    return cacheRef.current.value;
  }, [source]);

  return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}

// ---- Main Hook: useBotTaskDeck ----

export function useBotTaskDeck(
  ctx: TaskDeckCtxLike | null | undefined,
  botId: string,
  homeSessionId: string,
): UseBotTaskDeckResult {
  // Re-evaluate whenever optional Cordis services (`uiSession.sessionStatus`,
  // `remote.subagents`, `remote.session`) activate, reload, or context swaps.
  useOptionalServicesVersion();
  const effectiveCtx = ctx ?? sharedClientCtx;
  const chats = useBotsState((state) => (botId ? state.chatsByBot[botId]?.chats : undefined));
  const changeSeq = useBotsState((state) => state.changeSeq);
  const lastChangeScope = useBotsState((state) => state.lastChangeScope);

  const sessionsService = readOptionalService<TaskDeckCtxLike['sessions']>(effectiveCtx, 'sessions');
  const sessionStatusSource = readOptionalService<
    ExternalSnapshotSource<ReadonlyMap<string, SessionStatusEntryLike>>
  >(effectiveCtx, 'uiSession.sessionStatus');
  const remoteService = readOptionalService<TaskDeckCtxLike['remote']>(effectiveCtx, 'remote');
  const remoteSubagentsService = readOptionalService<
    NonNullable<TaskDeckCtxLike['remote']>['subagents']
  >(effectiveCtx, 'remote.subagents');
  const remoteSessionService = readOptionalService<
    NonNullable<TaskDeckCtxLike['remote']>['session']
  >(effectiveCtx, 'remote.session');

  // Subscribe reactively to Harness sessions.list (zero polling, referentially cached)
  const sessionList = useCachedExternalSnapshot(sessionsService?.list);

  // Subscribe reactively to Harness uiSession.sessionStatus (zero polling, referentially cached)
  const statusMap = useCachedExternalSnapshot(sessionStatusSource);

  // Subscribe reactively to shared standing cache
  const standingState = useSyncExternalStore(
    useCallback((listener: () => void) => {
      standingCacheListeners.add(listener);
      return () => { standingCacheListeners.delete(listener); };
    }, []),
    () => getStandingCacheEntry(botId),
    () => EMPTY_STANDING_ENTRY,
  );

  // Subscribe reactively to shared detail modal target
  const detailTarget = useSyncExternalStore(
    useCallback((listener: () => void) => {
      detailTargetListeners.add(listener);
      return () => { detailTargetListeners.delete(listener); };
    }, []),
    () => (botId ? (detailTargetByBot.get(botId) ?? null) : null),
    () => null,
  );

  // Initial standing load (deduplicated per botId)
  useEffect(() => {
    if (!botId) return;
    const entry = getStandingCacheEntry(botId);
    if (!entry.loaded && !entry.inflight) {
      void loadStandingTasksForBot(botId);
    }
  }, [botId]);

  // Reactive standing refresh on botsStore SSE `changeSeq` (zero polling)
  const prevChangeSeqRef = useRef(changeSeq);
  useEffect(() => {
    if (!botId) return;
    if (prevChangeSeqRef.current === changeSeq) return;
    prevChangeSeqRef.current = changeSeq;
    const relevant = botChangeConcerns(lastChangeScope, {
      botId,
      kinds: ['automations', 'lookAround', 'bot', 'workers', 'status'],
    });
    if (relevant) {
      void loadStandingTasksForBot(botId, { silent: true });
    }
  }, [botId, changeSeq, lastChangeScope]);

  // Reactive standing refresh on Harness `schedule/changed` (if available)
  useEffect(() => {
    if (!botId || typeof remoteService?.$on !== 'function') return undefined;
    try {
      const off = remoteService.$on('schedule/changed', () => {
        void loadStandingTasksForBot(botId, { silent: true });
      });
      return () => {
        if (typeof off === 'function') off();
      };
    } catch {
      return undefined;
    }
  }, [botId, remoteService]);

  const { running, recent } = useMemo(
    () => deriveTasksFromSources({
      botId,
      homeSessionId,
      sessionList,
      statusMap,
      chats: chats ?? [],
    }),
    [botId, homeSessionId, sessionList, statusMap, chats],
  );

  const snapshot = useMemo<BotTaskDeckSnapshot>(() => {
    const waitingApprovalCount = running.filter((t) => t.status === 'waiting_approval').length;
    const reviewReadyCount = running.filter((t) => t.status === 'review_ready').length;
    const activeSubagents = running.filter((t) => t.status === 'running').length;
    const activeStanding = standingState.items.filter((s) => s.runningNow).length;
    const runningCount = activeSubagents + activeStanding;
    const attentionCount = waitingApprovalCount + reviewReadyCount;
    return {
      botId,
      homeSessionId,
      running,
      standing: standingState.items,
      recent,
      attentionCount,
      runningCount,
      waitingApprovalCount,
      reviewReadyCount,
      standingLoading: standingState.loading,
      standingError: standingState.error,
      loaded: standingState.loaded,
      lastUpdatedAt: standingState.lastUpdatedAt,
    };
  }, [botId, homeSessionId, running, recent, standingState]);

  const openDetail = useCallback(
    (target: TaskDetailTarget) => {
      setDetailTargetForBot(target.botId || botId, target);
    },
    [botId],
  );

  const closeDetail = useCallback(() => {
    if (!botId) return;
    setDetailTargetForBot(botId, null);
  }, [botId]);

  const refreshStanding = useCallback(async () => {
    if (!botId) return;
    await loadStandingTasksForBot(botId);
  }, [botId]);

  const refresh = useCallback(async () => {
    if (!botId) return;
    if (homeSessionId && typeof sessionsService?.refreshProjections === 'function') {
      try {
        await sessionsService.refreshProjections(homeSessionId);
      } catch {
        // Non-fatal projection refresh failure.
      }
    }
    await loadStandingTasksForBot(botId);
  }, [botId, homeSessionId, sessionsService]);

  const toggleStanding = useCallback(
    async (card: StandingTaskCard, enabled: boolean) => {
      if (!botId) return;
      const res = await callBotRpc<{ ok?: boolean; card?: StandingTaskCard }>(
        RPC_METHODS.TASK_DECK_STANDING_TOGGLE,
        {
          botId,
          cardId: card.id,
          enabled,
          ...(card.expectedUpdatedAt ? { expectedUpdatedAt: card.expectedUpdatedAt } : {}),
        },
      );
      if (res?.card) {
        const current = getStandingCacheEntry(botId).items;
        updateStandingCache(botId, {
          items: current.map((item) => (item.id === card.id ? res.card! : item)),
          lastUpdatedAt: Date.now(),
        });
      } else {
        await loadStandingTasksForBot(botId, { silent: true });
      }
    },
    [botId],
  );

  const runStandingNow = useCallback(
    async (card: StandingTaskCard) => {
      if (!botId) return;
      const res = await callBotRpc<{ ok?: boolean; admitted?: boolean; card?: StandingTaskCard }>(
        RPC_METHODS.TASK_DECK_STANDING_RUN_NOW,
        { botId, cardId: card.id, background: true },
      );
      if (res?.card) {
        const current = getStandingCacheEntry(botId).items;
        updateStandingCache(botId, {
          items: current.map((item) => (item.id === card.id ? res.card! : item)),
          lastUpdatedAt: Date.now(),
        });
      } else {
        await loadStandingTasksForBot(botId, { silent: true });
      }
    },
    [botId],
  );

  const createStanding = useCallback(
    async (input: CreateStandingTaskInput): Promise<StandingTaskCard> => {
      if (!botId) throw new Error('botId is required');
      const cadenceSpec = extractCadenceSpec(input);
      const spec: Record<string, unknown> = {
        title: input.title.trim(),
        name: input.title.trim(),
        prompt: input.prompt.trim(),
        ...cadenceSpec,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
      };
      const res = await callBotRpc<{ ok?: boolean; card?: StandingTaskCard }>(
        RPC_METHODS.TASK_DECK_STANDING_CREATE,
        { botId, spec },
      );
      await loadStandingTasksForBot(botId, { silent: true });
      if (!res?.card) {
        throw new Error('Failed to create standing task');
      }
      return res.card;
    },
    [botId],
  );

  const deleteStanding = useCallback(
    async (card: StandingTaskCard) => {
      if (!botId) return;
      await callBotRpc(RPC_METHODS.TASK_DECK_STANDING_DELETE, {
        botId,
        cardId: card.id,
        ...(card.expectedUpdatedAt ? { expectedUpdatedAt: card.expectedUpdatedAt } : {}),
      });
      const current = getStandingCacheEntry(botId).items;
      updateStandingCache(botId, {
        items: current.filter((item) => item.id !== card.id),
        lastUpdatedAt: Date.now(),
      });
    },
    [botId],
  );

  const stopTask = useCallback(
    async (taskId: string, opts?: { dispatchId?: string | null; childSessionId?: string | null }) => {
      const childId = opts?.childSessionId || taskId;
      let stoppedViaHarness = false;
      const liveRemoteSubagents = remoteSubagentsService
        ?? readOptionalService<NonNullable<TaskDeckCtxLike['remote']>['subagents']>(
          effectiveCtx,
          'remote.subagents',
        );
      if (childId && typeof liveRemoteSubagents?.interruptByUser === 'function') {
        try {
          await liveRemoteSubagents.interruptByUser(childId);
          stoppedViaHarness = true;
        } catch {
          // Fall through to binding / RPC stop.
        }
      }
      if (!stoppedViaHarness && childId && typeof sessionsService?.binding === 'function') {
        try {
          const binding = sessionsService.binding(childId);
          if (typeof binding?.interrupt === 'function') {
            await binding.interrupt();
            stoppedViaHarness = true;
          }
        } catch {
          // Fall through to RPC stop.
        }
      }
      if (!stoppedViaHarness || opts?.dispatchId) {
        await callBotRpc(RPC_METHODS.WORK_STOP, {
          botId,
          dispatchId: opts?.dispatchId || taskId,
          workId: opts?.dispatchId || taskId,
          taskId,
        });
      }
    },
    [botId, effectiveCtx, remoteSubagentsService, sessionsService],
  );

  const fetchTaskDetail = useCallback(
    async (
      taskId: string,
      opts?: { parentSessionId?: string | null; worktreePath?: string | null; initialCard?: RunningTaskCard },
    ): Promise<TaskDetailData> => {
      let backend: Record<string, unknown> | null = null;
      try {
        backend = await callBotRpc<Record<string, unknown> | null>(
          RPC_METHODS.TASK_DECK_TASK_DETAIL,
          {
            botId,
            taskId,
            ...(opts?.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
            ...(opts?.worktreePath ? { worktreePath: opts.worktreePath } : {}),
          },
        );
      } catch (err) {
        // Re-throw only when we also have no local session/initialCard data to show.
        const localSnap = sessionsService?.list?.getSnapshot?.();
        if (!localSnap?.byId?.[taskId] && !opts?.initialCard) {
          throw err;
        }
      }

      const listSnap = sessionsService?.list?.getSnapshot?.();
      const liveStatusSource = sessionStatusSource
        ?? readOptionalService<ExternalSnapshotSource<ReadonlyMap<string, SessionStatusEntryLike>>>(
          effectiveCtx,
          'uiSession.sessionStatus',
        );
      const statusSnap = liveStatusSource?.getSnapshot?.();
      const byId = listSnap?.byId ?? {};
      const projections = listSnap?.projectionsBySession ?? {};

      const childSessionId = (typeof backend?.childSessionId === 'string' && backend.childSessionId)
        || opts?.initialCard?.childSessionId
        || taskId;
      const summary = byId[childSessionId];
      const proj = projections[childSessionId]?.values;
      const liveStatus = statusSnap?.get(childSessionId);
      const timing = proj?.subagentTiming ?? summary?.projectionValues?.subagentTiming;
      const usage = proj?.tokenUsage ?? summary?.projectionValues?.tokenUsage;
      const todos = proj?.todos ?? summary?.projectionValues?.todos ?? [];

      const rawWorktree = (backend?.worktree && typeof backend.worktree === 'object')
        ? (backend.worktree as Record<string, unknown>)
        : null;
      const worktree: TaskDetailWorktreeInfo | null = rawWorktree && rawWorktree.worktreePath
        ? {
            worktreePath: String(rawWorktree.worktreePath),
            branch: typeof rawWorktree.branch === 'string' ? rawWorktree.branch : null,
            repoRoot: typeof rawWorktree.repoRoot === 'string' ? rawWorktree.repoRoot : null,
            baseRef: typeof rawWorktree.baseRef === 'string' ? rawWorktree.baseRef : null,
            exists: Boolean(rawWorktree.exists),
            hasChanges: Boolean(rawWorktree.hasChanges),
            reviewReady: Boolean(rawWorktree.reviewReady),
            status: typeof rawWorktree.status === 'string' ? rawWorktree.status : null,
            changedFilesCount: typeof rawWorktree.changedFilesCount === 'number' ? rawWorktree.changedFilesCount : 0,
            expectedTargetOid: typeof rawWorktree.expectedTargetOid === 'string' ? rawWorktree.expectedTargetOid : null,
            expectedSourceTreeOid: typeof rawWorktree.expectedSourceTreeOid === 'string' ? rawWorktree.expectedSourceTreeOid : null,
          }
        : null;

      const rawBrief = (backend?.brief && typeof backend.brief === 'object')
        ? (backend.brief as Record<string, unknown>)
        : null;
      const briefSteps: TaskDetailBriefStep[] = Array.isArray(rawBrief?.steps)
        ? (rawBrief.steps as Array<Record<string, unknown>>).map((step) => ({
            seq: typeof step.seq === 'number' ? step.seq : undefined,
            state: typeof step.state === 'string' ? step.state : undefined,
            summary: String(step.summary ?? ''),
            outcome: typeof step.outcome === 'string' ? step.outcome : undefined,
            acceptedAt: typeof step.acceptedAt === 'number' ? step.acceptedAt : undefined,
          }))
        : [];

      const rawAnchor = (backend?.inlineAnchor && typeof backend.inlineAnchor === 'object')
        ? (backend.inlineAnchor as Record<string, unknown>)
        : null;

      const findCatalogEntry = (
        sid: string,
        parentHint?: string | null,
      ): { parentSessionId: string; entry: SubagentCatalogEntryLike } | null => {
        const searchParent = (pid: string): SubagentCatalogEntryLike | null => {
          const fromProj = projections[pid]?.values?.subagentCatalog;
          if (Array.isArray(fromProj)) {
            const hit = fromProj.find((item) => item?.id === sid);
            if (hit) return hit;
          }
          const fromSummary = byId[pid]?.projectionValues?.subagentCatalog;
          if (Array.isArray(fromSummary)) {
            const hit = fromSummary.find((item) => item?.id === sid);
            if (hit) return hit;
          }
          return null;
        };
        if (parentHint && parentHint !== sid) {
          const direct = searchParent(parentHint);
          if (direct) return { parentSessionId: parentHint, entry: direct };
        }
        for (const pid of Object.keys(projections)) {
          if (pid === sid || pid === parentHint) continue;
          const hit = searchParent(pid);
          if (hit) return { parentSessionId: pid, entry: hit };
        }
        for (const pid of Object.keys(byId)) {
          if (pid === sid || pid === parentHint || pid in projections) continue;
          const hit = searchParent(pid);
          if (hit) return { parentSessionId: pid, entry: hit };
        }
        return null;
      };

      const resolveSessionPageAddress = (
        sid: string,
        parentHint?: string | null,
        modeHint?: unknown,
      ): {
        address: SessionPageAddress;
        hasKnownSubagentMeta: boolean;
        catalogMode: SubagentAddressMode | null;
      } => {
        const trimmedHint = typeof parentHint === 'string' && parentHint.trim() && parentHint.trim() !== sid
          ? parentHint.trim()
          : null;
        const catalogHit = findCatalogEntry(sid, trimmedHint);
        const serviceAddr = typeof sessionsService?.subagentAddress === 'function'
          ? sessionsService.subagentAddress(sid)
          : undefined;
        const rawSummaryParent = byId[sid]?.parentSessionId ?? byId[sid]?.parentId;
        const summaryParent = typeof rawSummaryParent === 'string'
          && rawSummaryParent.trim()
          && rawSummaryParent.trim() !== sid
          ? rawSummaryParent.trim()
          : null;
        const serviceParent = typeof serviceAddr?.parentSessionId === 'string'
          && serviceAddr.parentSessionId.trim()
          && serviceAddr.parentSessionId.trim() !== sid
          ? serviceAddr.parentSessionId.trim()
          : null;

        if (catalogHit?.entry?.mode === 'external') {
          return {
            address: { kind: 'session', sessionId: sid },
            hasKnownSubagentMeta: false,
            catalogMode: null,
          };
        }

        const effectiveParentId = trimmedHint
          ?? catalogHit?.parentSessionId
          ?? serviceParent
          ?? summaryParent
          ?? null;

        if (!effectiveParentId) {
          return {
            address: { kind: 'session', sessionId: sid },
            hasKnownSubagentMeta: false,
            catalogMode: null,
          };
        }

        const catalogMode = normalizeSubagentMode(catalogHit?.entry?.mode);
        const hintedMode = normalizeSubagentMode(modeHint);
        const serviceMode = normalizeSubagentMode(serviceAddr?.mode);
        const mode: SubagentAddressMode = catalogMode
          ?? hintedMode
          ?? (serviceMode && serviceMode !== 'unknown' ? serviceMode : null)
          ?? serviceMode
          ?? 'continuable';

        return {
          address: {
            kind: 'subagent',
            parentSessionId: effectiveParentId,
            childSessionId: sid,
            mode,
          },
          hasKnownSubagentMeta: Boolean(catalogHit || serviceAddr),
          catalogMode,
        };
      };

      const loadEntriesForSession = async (
        sid: string,
        parentHint?: string | null,
        modeHint?: unknown,
      ): Promise<readonly SessionEventEntryLike[]> => {
        const bound = sessionsService?.binding?.(sid)?.eventSource?.getSnapshot?.()?.entries;
        if (Array.isArray(bound) && bound.length > 0) return bound;
        const sessionRemote = remoteSessionService
          ?? readOptionalService<NonNullable<TaskDeckCtxLike['remote']>['session']>(
            effectiveCtx,
            'remote.session',
          );
        if (sessionRemote && typeof sessionRemote.page === 'function') {
          const resolved = resolveSessionPageAddress(sid, parentHint, modeHint);
          const requestPage = async (
            address: SessionPageAddress,
          ): Promise<{ rows: readonly SessionEventEntryLike[] | null; errorCode: string | null }> => {
            try {
              const pageRes = await sessionRemote.page!({
                address,
                maxMessages: 40,
              }) as {
                ok?: boolean;
                error?: { code?: string };
                value?: { records?: readonly SessionEventEntryLike[]; entries?: readonly SessionEventEntryLike[] };
              };
              if (pageRes?.ok === false) {
                const code = typeof pageRes?.error?.code === 'string' ? pageRes.error.code : null;
                return { rows: null, errorCode: code };
              }
              const rows = pageRes?.value?.records ?? pageRes?.value?.entries;
              return { rows: Array.isArray(rows) ? rows : null, errorCode: null };
            } catch (err) {
              const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
                ? String((err as { code?: unknown }).code)
                : null;
              return { rows: null, errorCode: code };
            }
          };

          const first = await requestPage(resolved.address);
          if (first.rows) return first.rows;
          if (resolved.address.kind === 'subagent' && first.errorCode === 'subagent/unauthorized') {
            if (!resolved.catalogMode && resolved.address.mode !== 'unknown') {
              const retryUnknown = await requestPage({
                ...resolved.address,
                mode: 'unknown',
              });
              if (retryUnknown.rows) return retryUnknown.rows;
            }
            if (!resolved.hasKnownSubagentMeta) {
              const fallbackSession = await requestPage({ kind: 'session', sessionId: sid });
              if (fallbackSession.rows) return fallbackSession.rows;
            }
          }
        }
        return [];
      };

      const primaryParentSessionId = (typeof backend?.parentSessionId === 'string' && backend.parentSessionId.trim())
        || (typeof rawAnchor?.parentSessionId === 'string' && rawAnchor.parentSessionId.trim())
        || (typeof opts?.parentSessionId === 'string' && opts.parentSessionId.trim())
        || (typeof opts?.initialCard?.parentSessionId === 'string' && opts.initialCard.parentSessionId.trim())
        || (typeof summary?.parentSessionId === 'string' && summary.parentSessionId.trim())
        || (typeof summary?.parentId === 'string' && summary.parentId.trim())
        || (homeSessionId && homeSessionId !== childSessionId ? homeSessionId : null)
        || null;

      const mainEntries = await loadEntriesForSession(
        childSessionId,
        primaryParentSessionId,
        opts?.initialCard?.mode ?? (typeof backend?.mode === 'string' ? backend.mode : undefined),
      );
      const parsedMain = extractLogsAndToolsFromEvents(mainEntries);

      const backendSpec = (backend?.spec && typeof backend.spec === 'object')
        ? (backend.spec as Record<string, unknown>)
        : null;
      const backendExec = (backend?.execution && typeof backend.execution === 'object')
        ? (backend.execution as Record<string, unknown>)
        : null;
      const backendWork = (backend?.work && typeof backend.work === 'object')
        ? (backend.work as Record<string, unknown>)
        : null;
      const numOrNull = (val: unknown): number | null => (
        typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null
      );
      const backendStartedAt = numOrNull(backend?.startedAt)
        ?? numOrNull(backendWork?.startedAt)
        ?? numOrNull(backendExec?.createdAt)
        ?? numOrNull(backendWork?.createdAt);
      const backendEndedAt = numOrNull(backend?.settledAt)
        ?? numOrNull(backendExec?.settledAt)
        ?? numOrNull(backendWork?.closedAt);

      const waitingApproval = Boolean(liveStatus?.pendingInteraction) || Boolean(opts?.initialCard?.waitingApproval);
      const approvalSummary = liveStatus?.pendingInteraction
        ? String(liveStatus.pendingInteraction.summary ?? liveStatus.pendingInteraction.title ?? liveStatus.pendingInteraction.label ?? '')
        : (opts?.initialCard?.approvalSummary ?? null);
      const isRunningNow = liveStatus?.running ?? summary?.running ?? (backend?.status === 'running' || backend?.status === 'queued' || backend?.status === 'preparing' || backend?.status === 'verifying');
      const status: TaskCardStatus = isRunningNow
        ? (waitingApproval ? 'waiting_approval' : 'running')
        : normalizeBackendTaskStatus(
            typeof backend?.status === 'string' ? backend.status : opts?.initialCard?.status,
            Boolean(worktree?.reviewReady || opts?.initialCard?.reviewReady),
            waitingApproval,
          );

      const resolvedStartedAt = timing?.active?.since
        ?? backendStartedAt
        ?? opts?.initialCard?.startedAt
        ?? summary?.createdAt
        ?? null;
      const resolvedActiveSince = status === 'running' || status === 'waiting_approval'
        ? (timing?.active?.since ?? backendStartedAt ?? opts?.initialCard?.activeSince ?? resolvedStartedAt ?? Date.now())
        : null;
      const resolvedEndedAt = status !== 'running' && status !== 'waiting_approval'
        ? (timing?.lastTurnEndedAt ?? backendEndedAt ?? opts?.initialCard?.endedAt ?? summary?.updatedAt ?? null)
        : null;

      // Build participating / nested subagents list (include primary subagent + any nested catalog children)
      const nestedCatalog = proj?.subagentCatalog ?? summary?.projectionValues?.subagentCatalog ?? [];
      const subagents: TaskDetailSubagent[] = [];

      const buildSubagentEntry = async (
        sid: string,
        parentSid: string | null,
        name: string,
        role: string,
        preloadedEntries?: readonly SessionEventEntryLike[],
        modeHint?: unknown,
        primaryFallback?: {
          status: TaskCardStatus;
          startedAt: number | null;
          activeSince: number | null;
          endedAt: number | null;
        },
      ): Promise<TaskDetailSubagent> => {
        const subSummary = byId[sid];
        const subProj = projections[sid]?.values;
        const subLive = statusSnap?.get(sid);
        const subTiming = subProj?.subagentTiming ?? subSummary?.projectionValues?.subagentTiming;
        const subUsage = subProj?.tokenUsage ?? subSummary?.projectionValues?.tokenUsage;
        const subRunning = subLive?.running ?? subSummary?.running ?? (primaryFallback ? (primaryFallback.status === 'running' || primaryFallback.status === 'waiting_approval') : false);
        const subWaiting = Boolean(subLive?.pendingInteraction) || primaryFallback?.status === 'waiting_approval';
        const subFailed = Boolean(subLive?.completionFailed) || primaryFallback?.status === 'failed';
        const entries = preloadedEntries ?? await loadEntriesForSession(sid, parentSid, modeHint ?? role);
        const parsed = extractLogsAndToolsFromEvents(entries);
        const subStatus: TaskCardStatus = subWaiting
          ? 'waiting_approval'
          : subRunning
            ? 'running'
            : subFailed
              ? 'failed'
              : subTiming?.lastTurnCompleted === false && subTiming.lastTurnEndedAt
                ? 'stopped'
                : (primaryFallback?.status ?? 'completed');
        const subStartedAt = subTiming?.active?.since ?? subSummary?.createdAt ?? primaryFallback?.startedAt ?? null;
        return {
          id: sid,
          parentSessionId: parentSid,
          name,
          role,
          status: subStatus,
          stepSummary: parsed.latestStep ?? (typeof rawBrief?.latestStepSummary === 'string' && sid === childSessionId ? rawBrief.latestStepSummary : null),
          startedAt: subStartedAt,
          settledMs: subTiming?.settledMs ?? 0,
          activeSince: subRunning
            ? (subTiming?.active?.since ?? primaryFallback?.activeSince ?? subStartedAt ?? subSummary?.updatedAt ?? Date.now())
            : null,
          endedAt: !subRunning
            ? (subTiming?.lastTurnEndedAt ?? subSummary?.updatedAt ?? primaryFallback?.endedAt ?? null)
            : null,
          totalTokens: tokenTotalOf(subUsage),
          canStop: subRunning,
          logs: parsed.logs,
        };
      };

      const backendTitle = (typeof backend?.title === 'string' && backend.title.trim())
        || (typeof backend?.description === 'string' && backend.description.trim())
        || (typeof backendSpec?.title === 'string' && backendSpec.title.trim())
        || (typeof backendSpec?.summary === 'string' && backendSpec.summary.trim())
        || '';
      const initialTitle = opts?.initialCard?.title?.trim() || '';
      const initialIsRawId = !initialTitle
        || initialTitle === taskId
        || initialTitle === (typeof backend?.dispatchId === 'string' ? backend.dispatchId : '')
        || initialTitle === opts?.initialCard?.dispatchId;
      const primaryTitle = (!initialIsRawId ? initialTitle : '')
        || backendTitle
        || summary?.displayTitle?.trim()
        || summary?.title?.trim()
        || initialTitle
        || taskId;

      subagents.push(
        await buildSubagentEntry(
          childSessionId,
          primaryParentSessionId,
          primaryTitle,
          opts?.initialCard?.mode ?? (backend?.kind === 'remote-execution' ? 'remote' : 'worker'),
          mainEntries,
          undefined,
          {
            status,
            startedAt: resolvedStartedAt,
            activeSince: resolvedActiveSince,
            endedAt: resolvedEndedAt,
          },
        ),
      );

      for (const nested of nestedCatalog) {
        if (!nested?.id || nested.id === childSessionId) continue;
        const nSummary = byId[nested.id];
        subagents.push(
          await buildSubagentEntry(
            nested.id,
            childSessionId,
            nested.label?.trim() || nested.name?.trim() || nSummary?.displayTitle?.trim() || nested.id,
            nested.mode ?? 'subagent',
            undefined,
            nested.mode,
          ),
        );
      }

      const workspacePath = worktree?.repoRoot
        ?? worktree?.worktreePath
        ?? proj?.workingDirectory
        ?? summary?.cwd
        ?? opts?.initialCard?.workspacePath
        ?? null;

      return {
        taskId,
        botId,
        kind: (backend?.kind === 'remote-execution' || backend?.kind === 'execution')
          ? backend.kind
          : (opts?.initialCard?.kind ?? 'subagent'),
        status,
        title: primaryTitle,
        prompt: typeof backend?.prompt === 'string' ? backend.prompt : null,
        workspaceLabel: basenameOfPath(workspacePath) ?? opts?.initialCard?.workspaceLabel ?? null,
        workspacePath,
        branch: worktree?.branch ?? opts?.initialCard?.branch ?? null,
        worktree,
        startedAt: resolvedStartedAt,
        settledMs: timing?.settledMs ?? opts?.initialCard?.settledMs ?? 0,
        activeSince: resolvedActiveSince,
        endedAt: resolvedEndedAt,
        totalTokens: tokenTotalOf(usage) ?? opts?.initialCard?.totalTokens ?? null,
        waitingApproval,
        approvalSummary,
        todos,
        subagents,
        recentTools: parsedMain.tools,
        briefSteps,
        inlineAnchor: {
          callId: (typeof rawAnchor?.callId === 'string' ? rawAnchor.callId : null) ?? opts?.initialCard?.callId ?? null,
          parentSessionId: (typeof rawAnchor?.parentSessionId === 'string' ? rawAnchor.parentSessionId : null)
            ?? opts?.parentSessionId
            ?? homeSessionId
            ?? null,
          sessionId: (typeof rawAnchor?.sessionId === 'string' ? rawAnchor.sessionId : null) ?? childSessionId,
        },
        dispatchId: (typeof backend?.dispatchId === 'string' ? backend.dispatchId : null) ?? opts?.initialCard?.dispatchId ?? null,
        childSessionId,
        errorMessage: status === 'failed'
          ? (opts?.initialCard?.errorMessage ?? (typeof rawBrief?.latestStepSummary === 'string' ? rawBrief.latestStepSummary : null))
          : null,
      };
    },
    [botId, effectiveCtx, homeSessionId, remoteSessionService, sessionsService, sessionStatusSource],
  );

  const fetchStandingDetail = useCallback(
    async (cardId: string): Promise<StandingDetailData> => {
      const res = await callBotRpc<StandingDetailData>(RPC_METHODS.TASK_DECK_STANDING_DETAIL, {
        botId,
        cardId,
      });
      if (!res || typeof res !== 'object' || !res.card) {
        throw new Error('Standing task detail not found');
      }
      return res;
    },
    [botId],
  );

  const inspectWorkDiff = useCallback(
    async (params: Record<string, unknown>): Promise<TaskDeckWorkDiffResult> => {
      const res = await callBotRpc<TaskDeckWorkDiffResult | null>(
        RPC_METHODS.TASK_DECK_WORK_DIFF,
        { botId, ...params },
      );
      return res && typeof res === 'object' ? res : { ok: false };
    },
    [botId],
  );

  const mergeWork = useCallback(
    async (params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await callBotRpc<Record<string, unknown> | null>(
        RPC_METHODS.TASK_DECK_WORK_MERGE,
        { botId, ...params },
      );
      if (!res?.ok) throw new Error('Worktree merge did not complete cleanly.');
      return res;
    },
    [botId],
  );

  const discardWork = useCallback(
    async (params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await callBotRpc<Record<string, unknown> | null>(
        RPC_METHODS.TASK_DECK_WORK_DISCARD,
        { botId, ...params },
      );
      if (!res?.ok) throw new Error('Worktree discard did not complete cleanly.');
      return res;
    },
    [botId],
  );

  const jumpToChatAnchor = useCallback(
    (anchor: {
      callId?: string | null;
      sessionId?: string | null;
      focusApproval?: boolean;
      focusReview?: boolean;
    }) => {
      const targetSid = anchor.sessionId || homeSessionId;
      if (targetSid && targetSid !== botsStore.getState().activeSessionId) {
        botsStore.openBotChat(botId, targetSid);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(FLASH_CHAT_PANE_EVENT, { detail: { botId, sessionId: targetSid } }),
        );
      }
      if (typeof document === 'undefined') return;
      const scrollToTarget = () => {
        let el: HTMLElement | null = null;
        if (anchor.focusApproval) {
          el = document.querySelector<HTMLElement>(
            '[data-approval-key], [data-approval-card], [data-dsh-approval], [data-slot="conversation.input.dock"] [role="region"]',
          );
        }
        if (!el && anchor.focusReview) {
          el = document.querySelector<HTMLElement>('[data-bot-worktree-review], [data-bot-delegate-card]');
        }
        if (!el && anchor.callId) {
          el = document.querySelector<HTMLElement>(
            `[data-tool-call-id=${JSON.stringify(anchor.callId)}], [data-call-id=${JSON.stringify(anchor.callId)}]`,
          );
        }
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]');
        if (scroller) {
          scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
        }
      };
      if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
        window.setTimeout(scrollToTarget, 60);
      } else {
        scrollToTarget();
      }
    },
    [botId, homeSessionId],
  );

  const prefillChatAdjust = useCallback(
    (promptText: string) => {
      if (!promptText.trim()) return;
      if (homeSessionId && botsStore.getState().activeSessionId !== homeSessionId) {
        botsStore.openBotChat(botId, homeSessionId);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(PREFILL_CHAT_DRAFT_EVENT, {
            detail: { botId, sessionId: homeSessionId, text: promptText },
          }),
        );
      }
    },
    [botId, homeSessionId],
  );

  const actions = useMemo<BotTaskDeckActions>(
    () => ({
      refreshStanding,
      toggleStanding,
      runStandingNow,
      createStanding,
      deleteStanding,
      stopTask,
      fetchTaskDetail,
      fetchStandingDetail,
      inspectWorkDiff,
      mergeWork,
      discardWork,
      jumpToChatAnchor,
      prefillChatAdjust,
    }),
    [
      refreshStanding,
      toggleStanding,
      runStandingNow,
      createStanding,
      deleteStanding,
      stopTask,
      fetchTaskDetail,
      fetchStandingDetail,
      inspectWorkDiff,
      mergeWork,
      discardWork,
      jumpToChatAnchor,
      prefillChatAdjust,
    ],
  );

  return useMemo(
    () => ({ snapshot, actions, openDetail, closeDetail, detailTarget, refresh }),
    [snapshot, actions, openDetail, closeDetail, detailTarget, refresh],
  );
}
