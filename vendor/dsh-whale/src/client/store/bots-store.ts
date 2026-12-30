// Central reactive store for WhaleIsle Bots UI (built on React useSyncExternalStore).

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  DEFAULT_BOT_SIDEBAR_VIEW,
  normalizeBotChatFolds,
  normalizeBotSidebarView,
  normalizeSidebarBotsHeight,
  sortBotsBySidebarOrder,
  withBotChatFold,
} from '../../shared/bot-sidebar-logic.js';
import { createTranslator, normalizeLocale } from '../../shared/locales.js';
import {
  AUTH_STATES,
  LINK_STATES,
  RUNTIME_STATES,
  RPC_METHODS,
  BotRpcError,
  adoptBotCrew,
  approveGroupPlan,
  bindBotTargetKey,
  callBotRpc,
  clearBotTargetKeys,
  deriveTargetUxState,
  getBotTargetBinding,
  getBotTargetKey,
  getPetVoiceState,
  getSharedEnvRegistry,
  isBotTargetActiveForPolling,
  listBotCrew,
  readClientTargetAxes,
  registeredActiveBotTargets,
  registeredBotTargets,
  releaseBotCrew,
  renameBotGroup,
  replaceBotTargetBindings,
  subscribeBotEvents,
  sweepQuietBotChats,
  togglePetVoice,
  type BotChangeScope,
  type BotChatRow,
  type BotChatTree,
  type BotCrewAdoption,
  type BotEventsHostTarget,
  type BotGlobalSettings,
  type BotGroupRecord,
  type BotGroupReplyMode,
  type BotHostKind,
  type BotHostState,
  type BotListPayload,
  type BotModelCatalog,
  type BotModelOption,
  type BotRecord,
  type BotRpcOptions,
  type BotSidebarView,
  type BotTargetBinding,
  type ExecutionTargetKind,
  type ExecutionTargetRef,
  type PetVoiceState,
  type SharedEnvClientLike,
  type SharedEnvRegistryLike,
  type TargetAccessGates,
  type TargetAuthState,
  type TargetLinkState,
  type TargetRuntimeState,
  type TargetUxState,
  modelChoices,
} from './rpc';
import {
  isRealTargetKey,
  normalizeTargetKind,
  resolveBotTargetRef,
  type CloudDeviceSummary,
} from '../components/bot-host-display';
import type { HandToBotWorkspace } from '../components/HandToBotDialog';

export type { HandToBotWorkspace };

export type BotRightPanelTab = 'home' | 'connectors' | 'chats' | 'files';

export interface BotSettingsRoute {
  host: 'panel' | 'page';
  botId: string;
  page: string | null;
}

export interface NewBotModalDraft {
  templateId?: string;
  takeOverWorkspace?: { workspaceId?: string; name?: string; watches?: string; does?: string; reports?: string };
  initialName?: string;
  initialPurpose?: string;
  initialAvatar?: string;
  initialAvatarColor?: string;
}

export type BotsModalState =
  | { kind: 'new-bot'; draft?: NewBotModalDraft }
  | { kind: 'templates' }
  | { kind: 'group'; groupId?: string }
  | { kind: 'import'; initialTab?: 'apps' | 'package' }
  | { kind: 'share'; mode: 'export'; botId: string }
  | { kind: 'share'; mode: 'import'; initialJson?: string }
  | { kind: 'hand-to-bot'; workspace: HandToBotWorkspace; initialBotId?: string | null; initialPrompt?: string }
  | { kind: 'confirm-delete-bot'; botId: string }
  | { kind: 'confirm-new-home'; botId: string }
  | { kind: 'confirm-delete-group'; groupId: string };

export interface BotToast {
  id: string;
  message: string;
  tone?: 'info' | 'success' | 'error';
  actionLabel?: string;
  onAction?: () => void;
}

export interface BotSessionOpenOptions {
  target?: ExecutionTargetRef | null;
  botId?: string;
  botName?: string;
  owner?: string;
  hostKind?: BotHostKind;
  spaceId?: string | null;
  cwd?: string | null;
  shareSource?: string | null;
  originMachineId?: string | null;
  originDeviceId?: string | null;
  originHostName?: string | null;
  originPlatform?: string | null;
}

export const SESSION_DRAG_TYPE = 'application/x-dsh-session';
export const BOT_DRAG_TYPE = 'application/x-dsh-bot';

export interface BotsHostBridge {
  openSession?: (sessionId: string, options?: BotSessionOpenOptions) => void;
  ensureSessionRegistered?: (sessionId: string, options?: BotSessionOpenOptions) => void;
  resyncSession?: (sessionId: string, options?: BotSessionOpenOptions) => void;
  selectPanel?: (panelId: string, params?: Record<string, unknown>) => void;
  openGlobalSettings?: () => void;
  openModelSettings?: () => void;
  getLocale?: () => string;
  subscribeLocale?: (listener: (locale: string) => void) => () => void;
  copyText?: (text: string) => Promise<void> | void;
}

export interface BotSwitchProgress {
  state: 'switching' | 'confirming';
  direction: 'toCloud' | 'toLocal';
  operationId?: string;
  spaceId?: string;
}

export interface BotReconcileSummary {
  botId: string;
  hostState?: BotHostState | null;
  retired?: boolean;
  activeHostKind?: BotHostKind;
  spaceId?: string | null;
  placementEpoch?: number;
  activeRawSessionId?: string | null;
  pendingDraftCount?: number;
  pendingConflictCount?: number;
  pendingReconcileOutboundCount?: number;
  lastConfirmedCheckpointAtMs?: number | null;
}

export interface OfflineActiveBotBanner {
  botId: string;
  name: string;
  originMachineId: string;
  originHostName: string;
  sessionId?: string | null;
}

export type BotSessionIndex = ReadonlyMap<string, BotRecord>;

export function buildBotSessionIndex(
  bots: readonly BotRecord[],
  chatsByBot: Record<string, BotChatTree>,
): BotSessionIndex {
  const index = new Map<string, BotRecord>();
  for (const bot of bots) {
    if (!bot?.id) continue;
    // A single-host snapshot can still carry raw IDs. Index the same keys that openBotChat opens.
    const addSession = (id: string | null | undefined) => {
      const sessionId = resolveBotUiSessionId(bot, id);
      if (sessionId) index.set(sessionId, bot);
    };
    addSession(bot.chatSessionId ?? bot.activeRawSessionId);
    addSession(bot.homeSessionId);
    const tree = chatsByBot[bot.id];
    if (tree && Array.isArray(tree.chats)) {
      for (const chat of tree.chats) {
        addSession(chat.sessionId);
        addSession(chat.chatId);
        const recentWorkers = (chat as { recent?: Array<{ sessionId?: string }> }).recent;
        for (const list of [chat.running, chat.finished, recentWorkers]) {
          if (!Array.isArray(list)) continue;
          for (const worker of list) {
            addSession(worker?.sessionId);
          }
        }
      }
    }
    if (tree && Array.isArray(tree.workspaceChats)) {
      for (const chat of tree.workspaceChats) {
        addSession(chat?.sessionId);
      }
    }
  }
  return index;
}

export interface RemoteTargetHealth {
  targetKey: string;
  kind: BotHostKind;
  displayName: string;
  spaceId: string | null;
  offline: boolean;
  lastSyncedAt: number | null;
  error: string | null;
  authState?: TargetAuthState;
  runtimeState?: TargetRuntimeState;
  linkState?: TargetLinkState;
  uxState?: TargetUxState;
}

export function botTargetUxState(
  bot: BotRecord | null | undefined,
  remoteTargetHealth?: Record<string, RemoteTargetHealth>,
): TargetUxState | null {
  if (!bot) return null;
  const ref = resolveBotTargetRef(bot);
  if (ref.kind === 'local') {
    return { kind: 'active', label: '', tone: 'neutral', quiet: true };
  }
  if (!ref.targetKey) {
    return { kind: 'unknown', label: '', tone: 'neutral', quiet: true };
  }
  const client = getSharedEnvRegistry()?.get(ref.targetKey);
  if (client) {
    return deriveTargetUxState(readClientTargetAxes(client)) as TargetUxState;
  }
  const healthMap = remoteTargetHealth ?? botsStore.getState().remoteTargetHealth;
  const health = healthMap[ref.targetKey];
  if (health?.uxState) return health.uxState;
  if (health?.authState || health?.runtimeState || health?.linkState) {
    return deriveTargetUxState(health) as TargetUxState;
  }
  if (ref.authState || ref.runtimeState || ref.linkState) {
    return deriveTargetUxState(ref) as TargetUxState;
  }
  return { kind: 'unknown', label: '', tone: 'neutral', quiet: true };
}

export function remoteTargetUxState(
  health: RemoteTargetHealth | null | undefined,
): TargetUxState | null {
  if (!health) return null;
  if (health.uxState) return health.uxState;
  if (health.authState || health.runtimeState || health.linkState) {
    return deriveTargetUxState(health) as TargetUxState;
  }
  return health.offline
    ? (deriveTargetUxState({ authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.UNKNOWN, linkState: LINK_STATES.RECONNECTING }) as TargetUxState)
    : (deriveTargetUxState({ authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE }) as TargetUxState);
}

export interface BotsState extends BotGlobalSettings {
  loaded: boolean;
  loading: boolean;
  error: string | null;
  bots: BotRecord[];
  groups: BotGroupRecord[];
  chatsByBot: Record<string, BotChatTree>;
  sessionToBotIndex: BotSessionIndex;
  models: BotModelOption[];
  needsYou: Record<string, number>;
  needsYouAt: number;
  needsYouStaleInMs: number | null;
  sectionCollapsed: boolean;
  collapsedBotIds: string[];
  chatFolds: Record<string, 'open' | 'folded'>;
  activeBotId: string | null;
  activeGroupId: string | null;
  activeSessionId: string | null;
  rightPanelTab: BotRightPanelTab;
  rightPanelItemId: string | null;
  settingsRoute: BotSettingsRoute | null;
  modal: BotsModalState | null;
  toasts: BotToast[];
  startingSessionIds: string[];
  switchingBotIds: Record<string, BotSwitchProgress>;
  activeCloudSpaceId: string | null;
  accountHubSpaceId: string | null;
  activeTeamSpaceId: string | null;
  selfMachineId: string | null;
  localNodeId: string | null;
  cloudShareEnabled: boolean;
  cloudShareExcludedBotIds: string[];
  cloudDevices: CloudDeviceSummary[];
  remoteTargetHealth: Record<string, RemoteTargetHealth>;
  offlineActiveBotBanner: OfflineActiveBotBanner | null;
  voiceState: PetVoiceState | null;
  changeSeq: number;
  lastChangeScope: BotChangeScope | null;
}

const STORAGE_KEYS = {
  sectionCollapsed: 'dsh-bots.sectionCollapsed',
  collapsedBots: 'dsh-bots.collapsedBots',
  chatFolds: 'dsh-bots.chatFolds',
} as const;

function readStorageJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined' || !window.localStorage) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch (err) {
    console.warn(`[dsh-bots] Failed to read localStorage key ${key}`, err);
    return fallback;
  }
}

function writeStorageJson(key: string, value: unknown): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`[dsh-bots] Failed to write localStorage key ${key}`, err);
  }
}

function syncProjectsFirstAttribute(projectsFirst: boolean): void {
  if (typeof document === 'undefined') return;
  if (projectsFirst) document.documentElement.dataset.sidebarProjectsFirst = 'true';
  else delete document.documentElement.dataset.sidebarProjectsFirst;
}

function normalizeChatsMap(raw: Record<string, BotChatTree | BotChatRow[]> | undefined): Record<string, BotChatTree> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, BotChatTree> = {};
  for (const [botId, entry] of Object.entries(raw)) {
    if (Array.isArray(entry)) out[botId] = { botId, chats: entry };
    else if (entry && Array.isArray(entry.chats)) out[botId] = { botId, chats: entry.chats, workspaceChats: entry.workspaceChats };
  }
  return out;
}

function clearSeenDotState<T extends string | null | undefined>(dot: T): T {
  return dot === 'failed' || dot === 'interrupted' ? ('idle' as T) : dot;
}

export function resolveLiveBotNeedsYou(
  bot: Pick<BotRecord, 'id' | 'needsYouCount'> | null | undefined,
  needsYou: Record<string, number>,
): number {
  if (!bot) return 0;
  return needsYou[bot.id] ?? bot.needsYouCount ?? 0;
}

export function resolveBotAvatarDotState(
  bot: Pick<BotRecord, 'dotState' | 'chatDotState' | 'needsYouCount' | 'paused' | 'disconnected'> | null | undefined,
  liveNeedsYouCount: number,
): BotDotState | 'attention' | undefined {
  if (!bot) return undefined;
  if (liveNeedsYouCount > 0) return 'attention';
  if (bot.dotState === 'permission') {
    if (bot.chatDotState !== undefined) {
      return bot.chatDotState ?? undefined;
    }
    if ((bot.needsYouCount ?? 0) > 0) {
      return bot.paused ? 'paused' : (bot.disconnected ? 'disconnected' : 'idle');
    }
  }
  return bot.dotState ?? undefined;
}

export function resolveConversationAvatarStatus(
  bot: Pick<BotRecord, 'dotState' | 'chatDotState' | 'needsYouCount' | 'paused' | 'disconnected'> | null | undefined,
  liveNeedsYouCount: number,
): BotDotState | undefined {
  if (!bot) return undefined;
  if (bot.chatDotState !== undefined) {
    return bot.chatDotState ?? undefined;
  }
  if (bot.dotState === 'permission' && (liveNeedsYouCount > 0 || (bot.needsYouCount ?? 0) > 0)) {
    return bot.paused ? 'paused' : (bot.disconnected ? 'disconnected' : 'idle');
  }
  return bot.dotState ?? undefined;
}

function reconcileBotWithNeedsYou(bot: BotRecord, nextCount: number): BotRecord {
  const prevNeedsYou = bot.needsYouCount ?? 0;
  let nextDotState = bot.dotState;
  if (nextCount > 0) {
    nextDotState = 'permission';
  } else if (bot.dotState === 'permission') {
    if (bot.chatDotState !== undefined) {
      nextDotState = bot.chatDotState;
    } else if (prevNeedsYou > 0) {
      nextDotState = bot.paused ? 'paused' : (bot.disconnected ? 'disconnected' : 'idle');
    }
  }

  let nextActivityLine = bot.activityLine;
  if (bot.activityLine && typeof bot.activityLine === 'object' && bot.activityLine.kind === 'needYouElsewhere') {
    if (nextCount > 0) {
      if (bot.activityLine.count !== nextCount) {
        nextActivityLine = { ...bot.activityLine, count: nextCount };
      }
    } else if (bot.chatDotState !== 'permission') {
      nextActivityLine = null;
    }
  } else if (nextCount > 0 && prevNeedsYou === 0 && !bot.paused && !bot.disconnected && !bot.usageLimit) {
    nextActivityLine = { kind: 'needYouElsewhere', count: nextCount };
  }

  if (
    bot.needsYouCount === nextCount
    && nextDotState === bot.dotState
    && nextActivityLine === bot.activityLine
  ) {
    return bot;
  }
  return {
    ...bot,
    needsYouCount: nextCount,
    dotState: nextDotState,
    activityLine: nextActivityLine,
  };
}

function markTreeChatSeen(tree: BotChatTree | undefined, sessionId: string | null): BotChatTree | undefined {
  if (!tree) return undefined;
  const chats = tree.chats.map((c) => {
    if (sessionId && c.sessionId !== sessionId && c.chatId !== sessionId) return c;
    const row = c as BotChatRow & { dotState?: string | null };
    return { ...row, unread: false, ...(row.dotState ? { dotState: clearSeenDotState(row.dotState) } : {}) };
  });
  return { ...tree, chats };
}

function resolveKnownBotSession(bot: BotRecord | undefined): string | null { return bot?.chatSessionId ?? bot?.homeSessionId ?? null; }

function applyOpenedBotSession(prev: BotsState, botId: string, sid: string, known: string | null): BotsState {
  const bots = sid === known ? prev.bots : prev.bots.map((b) => (b.id === botId ? { ...b, chatSessionId: sid, homeSessionId: b.homeSessionId ?? sid } : b));
  return { ...prev, activeBotId: botId, activeGroupId: null, activeSessionId: sid, bots };
}

function extractNeedsYou(payload: BotListPayload) {
  const raw = payload.needsYou;
  if (raw && typeof raw === 'object' && 'counts' in raw && typeof raw.counts === 'object') {
    const nested = raw as { counts: Record<string, number>; at?: number; staleInMs?: number | null };
    return {
      counts: nested.counts ?? {},
      at: typeof nested.at === 'number' ? nested.at : Date.now(),
      staleInMs: typeof nested.staleInMs === 'number' ? nested.staleInMs : null,
    };
  }
  return {
    counts: (raw as Record<string, number>) ?? {},
    at: typeof payload.needsYouAt === 'number' ? payload.needsYouAt : Date.now(),
    staleInMs: typeof payload.needsYouStaleInMs === 'number' ? payload.needsYouStaleInMs : null,
  };
}

function resolveBotUiSessionId(_bot: BotRecord | undefined, sessionId: string | null | undefined): string | null {
  const cleanSid = typeof sessionId === 'string' ? sessionId.trim() : '';
  return cleanSid || null;
}

function buildOpenSessionOptions(bot: BotRecord | undefined, botId: string, owner = 'dsh-bots:home') {
  return {
    botId,
    ...(bot?.name ? { botName: bot.name } : {}),
    owner,
    ...(bot?.activeHostKind ? { hostKind: bot.activeHostKind } : {}),
    ...(bot?.target ? { target: bot.target } : {}),
    ...(bot?.spaceId ? { spaceId: bot.spaceId } : {}),
    ...(bot?.homePath ? { cwd: bot.homePath } : {}),
    ...(bot?.shareSource ? { shareSource: bot.shareSource } : {}),
    ...(bot?.originMachineId ? { originMachineId: bot.originMachineId } : {}),
    ...(bot?.originDeviceId ? { originDeviceId: bot.originDeviceId } : {}),
    ...(bot?.originHostName ? { originHostName: bot.originHostName } : {}),
    ...(bot?.originPlatform ? { originPlatform: bot.originPlatform } : {}),
  };
}

function mapChatTreeForHost(tree: BotChatTree | BotChatRow[] | undefined, botId: string): BotChatTree | undefined {
  if (!tree) return undefined;
  return Array.isArray(tree) ? { botId, chats: tree } : { ...tree, botId };
}

function normalizeNonNegativeCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function normalizeHostState(value: unknown): BotHostState | null | undefined {
  if (value === null) return null;
  if (
    value === 'active'
    || value === 'frozen'
    || value === 'retired'
    || value === 'switching'
    || value === 'confirming'
    || value === 'taken_over'
    || value === 'reconcile_pending'
  ) {
    return value;
  }
  return undefined;
}

export function isRetiredBot(
  bot: Pick<BotRecord, 'retired' | 'hostState' | 'placement'> | null | undefined,
): boolean {
  if (!bot) return false;
  return bot.hostState === 'retired'
    || bot.retired === true
    || bot.placement?.retired === true
    || bot.placement?.hostState === 'retired';
}

function resolveBotEpoch(
  bot: Pick<BotRecord, 'placementEpoch' | 'placement'> | null | undefined,
): number {
  const raw = bot?.placementEpoch ?? bot?.placement?.leaseEpoch ?? bot?.placement?.placementEpoch;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw));
}

function resolveBotRevision(
  bot: Pick<BotRecord, 'snapshotRevision' | 'placement'> | null | undefined,
): number {
  const raw = bot?.snapshotRevision ?? bot?.placement?.snapshotRevision;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw));
}

function hostStateRank(rawBot: BotRecord, normalizedHostState: BotHostState | null | undefined): number {
  if (normalizedHostState === 'retired' || rawBot.retired === true || rawBot.placement?.retired === true) {
    return 0;
  }
  if (normalizedHostState === 'frozen' || Boolean(rawBot.placement?.frozenOperationId)) return 1;
  return 2;
}

export function compareBotCandidates(a: BotRecord, b: BotRecord): number {
  const epochA = resolveBotEpoch(a);
  const epochB = resolveBotEpoch(b);
  if (epochA !== epochB) return epochA - epochB;

  const rankA = hostStateRank(a, normalizeHostState(a.hostState ?? a.placement?.hostState));
  const rankB = hostStateRank(b, normalizeHostState(b.hostState ?? b.placement?.hostState));
  if (rankA !== rankB) return rankA - rankB;

  const revA = resolveBotRevision(a);
  const revB = resolveBotRevision(b);
  if (revA !== revB) return revA - revB;

  const updA = a.lastActiveAt ?? a.updatedAt ?? a.createdAt ?? 0;
  const updB = b.lastActiveAt ?? b.updatedAt ?? b.createdAt ?? 0;
  return updA - updB;
}

/**
 * Unified tombstone + epoch barrier projector shared by `botsStore` and `SidebarBotsSection`.
 * Keeps retired tombstones during winner selection so higher-epoch tombstones suppress
 * stale lower-epoch caches (while same-epoch active beats retired), then hides pure
 * retired winners from visible lists and executable bindings.
 */
export function projectBotSnapshots(bots: readonly BotRecord[]): BotRecord[] {
  const winners = new Map<string, BotRecord>();
  for (const bot of bots) {
    if (!bot?.id) continue;
    const prev = winners.get(bot.id);
    if (!prev || compareBotCandidates(bot, prev) > 0) {
      winners.set(bot.id, bot);
    }
  }
  const visible: BotRecord[] = [];
  for (const winner of winners.values()) {
    if (!isRetiredBot(winner)) visible.push(winner);
  }
  return visible;
}

export interface HostBotSnapshot {
  target?: ExecutionTargetRef;
  hostKind: BotHostKind;
  spaceId?: string | null;
  payload: BotListPayload;
}

export interface MergeHostBotListsOptions {
  selfMachineId?: string | null;
}

function resolveGroupHostMeta(group: BotGroupRecord, snap: HostBotSnapshot): {
  hostKind: BotHostKind;
  spaceId: string | null;
  originMachineId: string | null;
  hostScope: string;
} {
  const isPeer = group.activeHostKind === 'peer-device'
    || group.activeHostKind === 'device-shared'
    || group.shareSource === 'live-peer';
  const hostKind: BotHostKind = isPeer
    ? 'peer-device'
    : (group.activeHostKind ?? snap.hostKind);
  const spaceId = hostKind === 'local' ? null : (group.spaceId ?? snap.spaceId ?? null);
  const originMachineId = typeof group.originMachineId === 'string' && group.originMachineId.trim()
    ? group.originMachineId.trim()
    : null;
  const hostScope = hostKind === 'local'
    ? 'local'
    : (isPeer ? `peer-device:${originMachineId ?? 'peer'}` : hostKind);
  return { hostKind, spaceId, originMachineId, hostScope };
}

function isBotLivePeer(bot: Pick<BotRecord, 'id' | 'target' | 'activeHostKind' | 'shareSource'> | null | undefined): boolean {
  return normalizeTargetKind(bot) === 'peer-device';
}

const PEER_HYDRATION_LIVE_KEYS = [
  'dotState',
  'status',
  'activityLine',
  'workers',
  'needsYouCount',
  'upNextCount',
  'paused',
  'disconnected',
  'usageLimit',
  'updatedAt',
] as const;

function hasLiveFieldValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Monotone merge for lazy `bots.get` hydration of device-shared peer bots:
 * fills in missing static metadata (`avatar`, `chatSessionId`, `description`, etc.)
 * without letting a slower response clobber fresher SSE/catalog live state.
 */
export function mergeHydratedPeerBot(entry: BotRecord, patch: Partial<BotRecord>): BotRecord {
  const entryRec = entry as unknown as Record<string, unknown>;
  const patchRec = patch as unknown as Record<string, unknown>;
  const entryUpdatedAt = typeof entryRec.updatedAt === 'number' && Number.isFinite(entryRec.updatedAt) ? entryRec.updatedAt : 0;
  const patchUpdatedAt = typeof patchRec.updatedAt === 'number' && Number.isFinite(patchRec.updatedAt) ? patchRec.updatedAt : 0;
  const entryIsNewer = entryUpdatedAt > 0 && patchUpdatedAt > 0 && entryUpdatedAt > patchUpdatedAt;
  const patchNotNewer = patchUpdatedAt === 0 || (entryUpdatedAt > 0 && patchUpdatedAt <= entryUpdatedAt);

  const merged: Record<string, unknown> = { ...entryRec, ...patchRec };
  for (const key of PEER_HYDRATION_LIVE_KEYS) {
    if (entryIsNewer && hasLiveFieldValue(entryRec[key])) {
      merged[key] = entryRec[key];
      continue;
    }
    if (patchNotNewer && hasLiveFieldValue(entryRec[key])) {
      merged[key] = entryRec[key];
    }
  }
  if (entryUpdatedAt > patchUpdatedAt) {
    merged.updatedAt = entryRec.updatedAt;
  }
  return merged as unknown as BotRecord;
}

/**
 * Deduplicate and merge bot snapshots from local + cloud hosts so each `botId` always
 * resolves to exactly ONE card governed by the highest authoritative `placementEpoch`.
 * Suppresses live-peer self-echo strictly when `shareSource === 'live-peer' && originMachineId === selfMachineId`.
 */
export function mergeHostBotLists(
  snapshots: readonly HostBotSnapshot[],
  options: MergeHostBotListsOptions = {},
): BotListPayload {
  const base = snapshots[0]?.payload ?? {};
  const selfMachineId = typeof options.selfMachineId === 'string' && options.selfMachineId.trim()
    ? options.selfMachineId.trim()
    : null;
  const winnerById = new Map<string, {
    bot: BotRecord;
    hostKind: BotHostKind;
    spaceId: string | null;
    epoch: number;
    stateRank: number;
    revision: number;
    updatedAt: number;
    chats?: BotChatTree;
    needsYou?: number;
  }>();
  const groupByKey = new Map<string, BotGroupRecord>();
  const needsYouCounts: Record<string, number> = {};
  let latestNeedsAt = 0;
  let minStaleInMs: number | null = null;

  for (const snap of snapshots) {
    const spaceId = snap.hostKind === 'local' ? null : (snap.spaceId ?? null);
    const chatsMap = normalizeChatsMap(snap.payload.chatsByBot);
    const snapNeeds = extractNeedsYou(snap.payload);
    if (snapNeeds.at > latestNeedsAt) latestNeedsAt = snapNeeds.at;
    if (snapNeeds.staleInMs !== null) {
      minStaleInMs = minStaleInMs === null ? snapNeeds.staleInMs : Math.min(minStaleInMs, snapNeeds.staleInMs);
    }

    for (const group of snap.payload.groups ?? []) {
      if (!group?.id) continue;
      const meta = resolveGroupHostMeta(group, snap);
      const groupTargetKey = meta.hostKind === 'local'
        ? 'local'
        : (isRealTargetKey(group.targetKey)
          ? group.targetKey.trim()
          : (isRealTargetKey(group.target?.targetKey)
            ? group.target.targetKey.trim()
            : (isRealTargetKey(snap.target?.targetKey) ? snap.target.targetKey.trim() : null)));
      const dedupeKey = `${groupTargetKey ?? meta.spaceId ?? ''}\u0000${meta.hostScope}\u0000${group.id}`;
      if (!groupByKey.has(dedupeKey)) {
        groupByKey.set(dedupeKey, {
          ...group,
          activeHostKind: meta.hostKind,
          targetKey: groupTargetKey,
          spaceId: meta.spaceId,
          ...(snap.target && meta.hostKind !== 'local' ? { target: { ...snap.target, targetKey: groupTargetKey } } : {}),
          ...(meta.originMachineId ? { originMachineId: meta.originMachineId } : {}),
        });
      }
    }

    for (const rawBot of snap.payload.bots ?? []) {
      if (!rawBot?.id) continue;
      const isPeerBot = normalizeTargetKind(rawBot) === 'peer-device';
      const effectiveHostKind: BotHostKind = isPeerBot
        ? 'peer-device'
        : (snap.target?.kind ?? rawBot.activeHostKind ?? snap.hostKind);
      const effectiveSpaceId = effectiveHostKind === 'local' ? null : (snap.target?.spaceId ?? rawBot.spaceId ?? spaceId);
      const originMachineId = typeof rawBot.originMachineId === 'string' && rawBot.originMachineId.trim()
        ? rawBot.originMachineId.trim()
        : undefined;
      if (
        selfMachineId
        && rawBot.shareSource === 'live-peer'
        && originMachineId
        && originMachineId === selfMachineId
      ) {
        continue;
      }
      const originDeviceId = typeof rawBot.originDeviceId === 'string' && rawBot.originDeviceId.trim()
        ? rawBot.originDeviceId.trim()
        : undefined;
      const originHostName = typeof rawBot.originHostName === 'string' && rawBot.originHostName.trim()
        ? rawBot.originHostName.trim()
        : undefined;
      const originPlatform = typeof rawBot.originPlatform === 'string' && rawBot.originPlatform.trim()
        ? rawBot.originPlatform.trim()
        : undefined;
      const epoch = resolveBotEpoch(rawBot);
      const revision = resolveBotRevision(rawBot);
      const updatedAt = rawBot.lastActiveAt ?? rawBot.updatedAt ?? rawBot.createdAt ?? 0;

      const pendingDraftCount = normalizeNonNegativeCount(rawBot.pendingDraftCount);
      const pendingConflictCount = normalizeNonNegativeCount(rawBot.pendingConflictCount);
      const pendingReconcileOutboundCount = normalizeNonNegativeCount(rawBot.pendingReconcileOutboundCount);
      const lastConfirmedCheckpointAtMs = typeof rawBot.lastConfirmedCheckpointAtMs === 'number'
        && Number.isFinite(rawBot.lastConfirmedCheckpointAtMs)
        ? rawBot.lastConfirmedCheckpointAtMs
        : (rawBot.lastConfirmedCheckpointAtMs === null ? null : undefined);
      const normalizedHostState = normalizeHostState(rawBot.hostState ?? rawBot.placement?.hostState);
      const stateRank = hostStateRank(rawBot, normalizedHostState);

      // A host only knows its own native IDs. It cannot assign a desktop
      // connection or override which account delivered this snapshot.
      const provenanceKind: ExecutionTargetKind = isPeerBot
        ? 'peer-device'
        : normalizeTargetKind({ ...rawBot, activeHostKind: effectiveHostKind, spaceId: effectiveSpaceId });
      const targetRef: ExecutionTargetRef = snap.target
        ? {
          ...snap.target,
          kind: isPeerBot ? 'peer-device' : snap.target.kind,
          provenanceKind,
          targetKey: snap.target.kind === 'local'
            ? 'local'
            : (isRealTargetKey(snap.target.targetKey) ? snap.target.targetKey.trim() : null),
        }
        : resolveBotTargetRef({
          ...rawBot,
          activeHostKind: effectiveHostKind,
          spaceId: effectiveSpaceId,
        });

      const projectedBot: BotRecord = {
        ...rawBot,
        target: targetRef,
        provenanceKind,
        activeHostKind: effectiveHostKind,
        spaceId: effectiveSpaceId,
        placementEpoch: epoch,
        ...(originMachineId ? { originMachineId } : {}),
        ...(originDeviceId ? { originDeviceId } : {}),
        ...(originHostName ? { originHostName } : {}),
        ...(originPlatform ? { originPlatform } : {}),
        ...(!rawBot.hostName && originHostName ? { hostName: originHostName } : {}),
        ...(revision > 0 ? { snapshotRevision: revision } : {}),
        ...(normalizedHostState !== undefined ? { hostState: normalizedHostState } : {}),
        ...(pendingDraftCount !== undefined ? { pendingDraftCount } : {}),
        ...(pendingConflictCount !== undefined ? { pendingConflictCount } : {}),
        ...(pendingReconcileOutboundCount !== undefined ? { pendingReconcileOutboundCount } : {}),
        ...(lastConfirmedCheckpointAtMs !== undefined ? { lastConfirmedCheckpointAtMs } : {}),
      };
      const projectedTree = mapChatTreeForHost(chatsMap[rawBot.id], rawBot.id);
      const botNeeds = snapNeeds.counts[rawBot.id];

      const prev = winnerById.get(rawBot.id);
      const shouldReplace = !prev || compareBotCandidates(projectedBot, prev.bot) > 0;
      if (shouldReplace) {
        winnerById.set(rawBot.id, {
          bot: projectedBot,
          hostKind: effectiveHostKind,
          spaceId: effectiveSpaceId,
          epoch,
          stateRank,
          revision,
          updatedAt,
          chats: projectedTree,
          needsYou: botNeeds,
        });
      }
    }
  }

  const mergedBots: BotRecord[] = [];
  const mergedChats: Record<string, BotChatTree> = {};
  for (const [botId, winner] of winnerById.entries()) {
    if (isRetiredBot(winner.bot)) continue;
    mergedBots.push(winner.bot);
    if (winner.chats) mergedChats[botId] = winner.chats;
    if (typeof winner.needsYou === 'number') needsYouCounts[botId] = winner.needsYou;
  }

  return {
    ...base,
    bots: mergedBots,
    groups: [...groupByKey.values()],
    chatsByBot: mergedChats,
    needsYou: {
      counts: needsYouCounts,
      at: latestNeedsAt || Date.now(),
      staleInMs: minStaleInMs,
    },
  };
}

const BOT_SWITCH_ERROR_ZH: Record<string, string> = {
  BOT_SWITCH_BLOCKED_ACTIVE_GROUP: '该队友仍在进行中的群聊里，请先暂停或移出群聊后再切换',
  BOT_SWITCH_BLOCKED_ACTIVE_WORKER: '该队友有进行中的后台任务，请等待完成或停止后再切换',
  BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT: '该队友存在未关闭的支线会话，请先关闭后再切换',
  BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER: '该队友连接了暂不支持跨端迁移的消息渠道，请先断开后再切换',
  BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET: '检测到未加密敏感信息，已阻止切换。请移除明文密钥后重试。',
  IDEMPOTENCY_DIGEST_MISMATCH: '切换请求校验不一致，请重试',
  STALE_LEASE_EPOCH: '运行环境已变化，已自动刷新，请稍后重试',
  VERIFICATION_FAILED: '目标环境验证未通过，已留在原环境继续运行，请稍后重试。',
  APPROVAL_ALREADY_CONSUMED: '该一次性授权已使用，无法重复执行',
  APPROVAL_ACTION_DIGEST_MISMATCH: '待执行操作与已批准内容不一致，已拒绝执行',
  APPROVAL_EXPIRED: '审批已过期，请重新确认',
  STANDING_GRANT_REVOKED: '授权已撤销，已停止后续写入。',
  GROUP_DELIVERY_DUPLICATE: '重复的群组消息已自动合并',
  FAILOVER_DISABLED: '未启用云端自动接管，请先在设置中开启。',
  FAILOVER_GRACE_NOT_ELAPSED: '本机离线尚未超过宽限期，暂不可由云端接管，请稍后再试。',
  FAILOVER_POLICY_CONFLICT: '自动接管与离线本机执行不能同时开启，请先关闭其中一项。',
  CHANNEL_NOT_TAKEOVER_ELIGIBLE: '有消息渠道不支持云端接管，请先断开后再开启自动接管。',
  OUTBOUND_PENDING_RECONCILE: '有外部消息发送结果未知，已暂停自动重发，需人工确认。',
};

const BOT_SWITCH_ERROR_EN: Record<string, string> = {
  BOT_SWITCH_BLOCKED_ACTIVE_GROUP: 'This teammate is in an active group chat. Pause or remove it from the group chat before switching.',
  BOT_SWITCH_BLOCKED_ACTIVE_WORKER: 'This teammate has active background workers. Wait for completion or stop them before switching.',
  BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT: 'This teammate has active side sessions. Close them before switching.',
  BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER: 'This teammate is connected to a message channel that can’t migrate yet. Disconnect it before switching',
  BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET: 'Unencrypted sensitive data detected; switch blocked. Remove plaintext secrets and try again.',
  IDEMPOTENCY_DIGEST_MISMATCH: 'The switch request doesn’t match. Try again',
  STALE_LEASE_EPOCH: 'The runtime environment changed. Routing refreshed automatically; try again later',
  VERIFICATION_FAILED: 'Target environment verification failed; staying on the current host. Try again later.',
  APPROVAL_ALREADY_CONSUMED: 'This one-time approval was already used',
  APPROVAL_ACTION_DIGEST_MISMATCH: 'The action doesn’t match the approved request. Execution was denied',
  APPROVAL_EXPIRED: 'Approval expired. Confirm again.',
  STANDING_GRANT_REVOKED: 'Authorization was revoked, so further writes stopped.',
  GROUP_DELIVERY_DUPLICATE: 'Duplicate group messages were merged automatically',
  FAILOVER_DISABLED: 'Cloud auto-failover is disabled. Turn it on in settings first.',
  FAILOVER_GRACE_NOT_ELAPSED: 'Offline grace period hasn’t ended yet. Wait and try again later.',
  FAILOVER_POLICY_CONFLICT: 'Auto-failover and offline local execution can’t both be on. Turn off one first.',
  CHANNEL_NOT_TAKEOVER_ELIGIBLE: 'A connected channel doesn’t support cloud takeover. Disconnect it before enabling auto-failover.',
  OUTBOUND_PENDING_RECONCILE: 'Some external messages have unknown outcomes. Auto-retry is paused pending manual confirmation.',
};

function switchEndpoint(targets: ExecutionTargetRef[], selector: Partial<ExecutionTargetRef>): ExecutionTargetRef | null {
  if (selector.kind === 'local') {
    if (selector.connectionId && selector.connectionId !== 'local') return null;
    return { kind: 'local', connectionId: 'local', targetKey: 'local' };
  }
  const matches = targets.filter(target => target.kind === selector.kind
    && (!selector.targetKey || selector.targetKey === target.targetKey)
    && (!selector.connectionId || selector.connectionId === target.connectionId)
    && (!selector.spaceId || selector.spaceId === target.spaceId)
    && (selector.generationId === undefined || selector.generationId === target.generationId));
  if (matches.length !== 1 || !matches[0].connectionId || matches[0].available === false
    || matches[0].authenticated === false) return null;
  return matches[0];
}

function toTransferEndpoint(target: ExecutionTargetRef): Record<string, unknown> {
  const gen = target.generationId;
  return {
    connectionId: target.connectionId,
    ...(typeof gen === 'number' && Number.isInteger(gen) && gen > 0 ? { generationId: gen } : {}),
    ...(target.spaceId ? { spaceId: target.spaceId } : {}),
    ...(target.displayName ? { displayName: target.displayName } : {}),
  };
}

export function botAutomationState(bot: BotRecord) {
  return {
    ...bot.automationState,
    runningWorkers: Math.max(bot.automationState?.runningWorkers ?? 0,
      (bot.workers?.working ?? 0) + (bot.workers?.permission ?? 0)),
  };
}

interface CloudV2SwitchControllerLike {
  switchEntity?: (req: {
    entityId: string;
    entityKind: 'bot' | 'session';
    dstTarget: Partial<ExecutionTargetRef> & { kind: ExecutionTargetKind };
    srcTarget?: Partial<ExecutionTargetRef>;
    displayName?: string;
    botAutomationState: ReturnType<typeof botAutomationState>;
  }) => Promise<{ ok: boolean; state?: string; opId?: string; error?: string }>;
  openTargetMenu?: (req: {
    entityKind: 'bot';
    entityId: string;
    displayName: string;
    currentTarget: ReturnType<typeof resolveBotTargetRef>;
    botAutomationState: ReturnType<typeof botAutomationState>;
    anchorRect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  }) => boolean;
  subscribe?: (listener: () => void) => () => void;
  issue?: (id: string) => { text: string; retry?: () => Promise<unknown> } | null;
  dismissIssue?: (id: string) => void;
}

interface CloudV2BridgeLike {
  getState?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  listTargets?: () => Promise<ExecutionTargetRef[]> | ExecutionTargetRef[];
  ensureReady?: (payload: {
    connectionId?: string | null;
    spaceId?: string | null;
    generationId?: number;
    wake?: boolean;
  }) => Promise<{ ok?: boolean; code?: string; error?: string; message?: string; probe?: Record<string, unknown> }>;
  transferStart?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  transferRespond?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onStateChanged?: (listener: (next: Record<string, unknown>) => void) => (() => void) | void;
}

function getCloudV2Bridge(): CloudV2BridgeLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    shell?: { cloudV2?: CloudV2BridgeLike };
  };
  return win.shell?.cloudV2 ?? null;
}

export function getSharedCloudV2SwitchController(): CloudV2SwitchControllerLike | null {
  const g = globalThis as unknown as { __DSH_CLOUD_V2_SWITCH__?: CloudV2SwitchControllerLike | null };
  return g.__DSH_CLOUD_V2_SWITCH__ ?? null;
}

const withoutCloudSubscription = () => () => {};

export function useBotSwitchIssue(botId: string) {
  const cloud = getSharedCloudV2SwitchController();
  const read = () => cloud?.issue?.(botId) ?? null;
  const issue = useSyncExternalStore(cloud?.subscribe ?? withoutCloudSubscription, read, read);
  return issue && { ...issue, dismiss: () => cloud?.dismissIssue?.(botId) };
}

export function isBotHostSwitchAvailable(): boolean {
  return Boolean(
    typeof getSharedCloudV2SwitchController()?.switchEntity === 'function'
    || typeof getCloudV2Bridge()?.transferStart === 'function',
  );
}

function buildInitialState(): BotsState {
  const savedCollapsed = readStorageJson<boolean>(STORAGE_KEYS.sectionCollapsed, false);
  const savedBotCollapsed = readStorageJson<string[]>(STORAGE_KEYS.collapsedBots, []);
  const savedFolds = normalizeBotChatFolds(readStorageJson<Record<string, string>>(STORAGE_KEYS.chatFolds, {}));
  return {
    loaded: false, loading: false, error: null,
    bots: [], groups: [], chatsByBot: {}, sessionToBotIndex: new Map<string, BotRecord>(), models: [],
    needsYou: {}, needsYouAt: 0, needsYouStaleInMs: null,
    botsEnabled: true, skipNewHomeChatConfirm: false, hideBotCreatedWorkspaces: true,
    botSidebarView: { ...DEFAULT_BOT_SIDEBAR_VIEW } as BotSidebarView,
    sidebarBotsHeight: null, sidebarProjectsFirst: false, petBotId: null,
    sectionCollapsed: Boolean(savedCollapsed),
    collapsedBotIds: Array.isArray(savedBotCollapsed) ? savedBotCollapsed : [],
    chatFolds: savedFolds as Record<string, 'open' | 'folded'>,
    activeBotId: null, activeGroupId: null, activeSessionId: null,
    rightPanelTab: 'home', rightPanelItemId: null, settingsRoute: null,
    modal: null, toasts: [], startingSessionIds: [],
    switchingBotIds: {},
    activeCloudSpaceId: null,
    accountHubSpaceId: null,
    activeTeamSpaceId: null,
    selfMachineId: null,
    localNodeId: null,
    cloudShareEnabled: false,
    cloudShareExcludedBotIds: [],
    cloudDevices: [],
    remoteTargetHealth: {},
    offlineActiveBotBanner: null,
    voiceState: null, changeSeq: 0, lastChangeScope: null,
  };
}

class BotsStore {
  private state: BotsState = buildInitialState();
  private listeners = new Set<() => void>();
  private changeListeners = new Set<(scope: BotChangeScope) => void>();
  private host: BotsHostBridge = {};
  private sseStreamsByKey = new Map<string, { client: SharedEnvClientLike | null; streamKey: string; dispose: () => void }>();
  private unsubCloudState: (() => void) | null = null;
  private unsubRegistry: (() => void) | null = null;
  private subscribedRegistry: SharedEnvRegistryLike | null = null;
  private lastRegistryRefreshSig = '';
  private clientIdentitySeq = 0;
  private readonly clientIdentityIds = new WeakMap<object, number>();
  private readonly wakeInFlightByKey = new Map<string, Promise<boolean>>();
  private unsubEpochDrift: (() => void) | null = null;
  private unsubStaleLeaseEpoch: (() => void) | null = null;
  private unsubOutboundPending: (() => void) | null = null;
  private refreshTimer: number | null = null;
  private inboxTimer: number | null = null;
  private started = false;
  private editVersion = 0;
  private refreshGen = 0;
  private cloudStateSeq = -1;
  private cloudDevicesGen = 0;
  private cloudDevicesContextKey: string | null = null;
  private cloudDevicesInFlight: Promise<void> | null = null;
  private cloudDevicesInFlightKey: string | null = null;
  private lastCloudAccountKey: string | null = null;
  private selectionSeq = 0;
  private toastSeq = 0;
  private readonly toastTimers = new Map<string, number>();
  private readonly deletingBotIds = new Set<string>();
  private readonly deletedBotTimestamps = new Map<string, number>();
  private readonly staleToastAtByBot = new Map<string, number>();
  private readonly offlinePeerMachineIds = new Set<string>();
  private readonly lastRemoteSnapshots = new Map<string, HostBotSnapshot>();
  private readonly knownCloudTargets = new Map<string, {
    displayName?: string;
    connectionState?: string | null;
    authState?: string | null;
    runtimeState?: string | null;
    linkState?: string | null;
  }>();
  private peerBotHydrateGen = 0;
  private readonly hydratedPeerBotIds = new Set<string>();
  private readonly hydratingPeerBotIds = new Set<string>();
  private readonly peerBotHydrateAttempts = new Map<string, number>();
  private readonly peerBotHydrateTimers = new Map<string, ReturnType<typeof setTimeout>>();

  getState = (): BotsState => this.state;

  getBotBySessionId = (sessionId: string | null | undefined): BotRecord | null => {
    if (!sessionId) return null;
    return this.state.sessionToBotIndex.get(sessionId) ?? null;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  subscribeChanges = (listener: (scope: BotChangeScope) => void): (() => void) => {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  };

  bindHost(bridge: BotsHostBridge): void { this.host = { ...this.host, ...bridge }; }
  getHost(): BotsHostBridge { return this.host; }

  private setState(updater: Partial<BotsState> | ((prev: BotsState) => BotsState)): void {
    const prev = this.state;
    const rawNext = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    if (rawNext === prev) return;
    const next = (rawNext.bots !== prev.bots || rawNext.chatsByBot !== prev.chatsByBot)
      ? { ...rawNext, sessionToBotIndex: buildBotSessionIndex(rawNext.bots, rawNext.chatsByBot) }
      : rawNext;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  private getClientIdentityId(client: SharedEnvClientLike | null): number {
    if (!client) return 0;
    let id = this.clientIdentityIds.get(client);
    if (id === undefined) {
      this.clientIdentitySeq += 1;
      id = this.clientIdentitySeq;
      this.clientIdentityIds.set(client, id);
    }
    return id;
  }

  private computeRegistryRefreshSignature(): string {
    const rows = registeredBotTargets()
      .map((t) => {
        const client = getSharedEnvRegistry()?.get(t.targetKey) ?? null;
        return `${t.targetKey}|${t.generationId ?? 0}|${this.getClientIdentityId(client)}|${t.authState}|${t.runtimeState}|${t.linkState}`;
      })
      .sort();
    return rows.join(';');
  }

  private ensureRegistrySubscription(): void {
    const registry = getSharedEnvRegistry();
    if (registry === this.subscribedRegistry) return;
    this.unsubRegistry?.();
    this.unsubRegistry = null;
    this.subscribedRegistry = registry;
    if (registry && typeof registry.subscribe === 'function') {
      this.lastRegistryRefreshSig = this.computeRegistryRefreshSignature();
      this.unsubRegistry = registry.subscribe(() => {
        if (!this.started) return;
        this.syncSseStreams();
        const nextSig = this.computeRegistryRefreshSignature();
        if (nextSig !== this.lastRegistryRefreshSig) {
          this.lastRegistryRefreshSig = nextSig;
          this.scheduleRefresh();
        }
      });
    }
  }

  private buildSseHostTargets(): Array<{ id: string; client: SharedEnvClientLike | null; streamKey: string; target: BotEventsHostTarget }> {
    const entries: Array<{ id: string; client: SharedEnvClientLike | null; streamKey: string; target: BotEventsHostTarget }> = [
      { id: 'local', client: null, streamKey: 'local', target: { hostKind: 'local', targetKey: 'local', spaceId: null } },
    ];
    const registry = getSharedEnvRegistry();
    for (const remote of registeredActiveBotTargets()) {
      const client = registry?.get(remote.targetKey) ?? null;
      if (!client) continue;
      entries.push({
        id: remote.targetKey,
        client,
        streamKey: JSON.stringify([remote.targetKey, remote.generationId, remote.spaceId, this.getClientIdentityId(client)]),
        target: { hostKind: remote.kind, targetKey: remote.targetKey, spaceId: remote.spaceId },
      });
    }
    return entries;
  }

  private syncSseStreams(): void {
    if (!this.started) {
      this.closeAllSseStreams();
      return;
    }
    const desired = this.buildSseHostTargets();
    const desiredMap = new Map(desired.map((entry) => [entry.id, entry]));

    for (const [id, active] of [...this.sseStreamsByKey.entries()]) {
      const next = desiredMap.get(id);
      if (!next || next.streamKey !== active.streamKey || next.client !== active.client) {
        active.dispose();
        this.sseStreamsByKey.delete(id);
      }
    }

    for (const entry of desired) {
      if (this.sseStreamsByKey.has(entry.id)) continue;
      const dispose = subscribeBotEvents({
        onChanged: (scope) => this.handleSseChange(scope),
        onReady: () => { this.scheduleRefresh(); },
        onReconnect: () => { void this.refresh(); },
        onError: (err) => { console.warn('[dsh-bots] SSE connection error; will retry', err); },
      }, { hosts: [entry.target], intent: 'passive' });
      this.sseStreamsByKey.set(entry.id, { client: entry.client, streamKey: entry.streamKey, dispose });
    }
  }

  private closeAllSseStreams(): void {
    for (const active of this.sseStreamsByKey.values()) {
      active.dispose();
    }
    this.sseStreamsByKey.clear();
  }

  dismissOfflineActiveBotBanner(): void {
    this.setState((prev) => {
      if (!prev.offlineActiveBotBanner) return prev;
      const bannerBotId = prev.offlineActiveBotBanner.botId;
      return {
        ...prev,
        offlineActiveBotBanner: null,
        activeBotId: prev.activeBotId === bannerBotId ? null : prev.activeBotId,
      };
    });
  }

  applyCloudV2State(snapshot: Record<string, unknown> | null | undefined): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (typeof snapshot.stateSeq === 'number') {
      if (snapshot.stateSeq < this.cloudStateSeq) return;
      this.cloudStateSeq = snapshot.stateSeq;
    }
    const activeTransfers = Array.isArray(snapshot.activeTransfers)
      ? (snapshot.activeTransfers as Array<Record<string, unknown>>)
      : [];
    const nextSwitching: Record<string, BotSwitchProgress> = {};
    for (const tr of activeTransfers) {
      if (tr?.entityKind !== 'bot' || typeof tr.entityId !== 'string') continue;
      const stateStr = String(tr.state || '').toUpperCase();
      if (['COMPLETED', 'FORKED', 'RETURNED', 'ABORTED', 'ROLLED_BACK', 'CANCELLED'].includes(stateStr)) continue;
      nextSwitching[tr.entityId] = {
        state: stateStr === 'CONFIRMING' ? 'confirming' : 'switching',
        direction: tr.direction === 'cloud-to-local' ? 'toLocal' : 'toCloud',
        operationId: typeof tr.opId === 'string' ? tr.opId : undefined,
      };
    }
    const hasTargetsList = Array.isArray(snapshot.targets);
    const hasConnectionsList = Array.isArray(snapshot.connections);
    let evictedRemoteSnapshot = false;
    if (hasTargetsList || hasConnectionsList) {
      const savedTargetKeys = new Set<string>();
      const savedConnectionIds = new Set<string>();
      const revokedTargetKeys = new Set<string>();
      const revokedConnectionIds = new Set<string>();
      const nextKnown = new Map<string, {
        displayName?: string;
        connectionState?: string | null;
        authState?: string | null;
        runtimeState?: string | null;
        linkState?: string | null;
      }>();
      const isRevokedOrSignedOut = (authState: unknown): boolean => (
        authState === AUTH_STATES.AUTH_EXPIRED || authState === AUTH_STATES.SIGNED_OUT
      );
      if (hasTargetsList) {
        for (const item of snapshot.targets as Array<Record<string, unknown>>) {
          if (!item || typeof item !== 'object' || item.kind === 'local') continue;
          const tk = typeof item.targetKey === 'string' && item.targetKey ? item.targetKey : null;
          if (!tk) continue;
          const connId = typeof item.connectionId === 'string' && item.connectionId ? item.connectionId : null;
          const authState = typeof item.authState === 'string' ? item.authState : null;
          const runtimeState = typeof item.runtimeState === 'string' ? item.runtimeState : null;
          const linkState = typeof item.linkState === 'string' ? item.linkState : null;
          savedTargetKeys.add(tk);
          if (connId) savedConnectionIds.add(connId);
          if (isRevokedOrSignedOut(authState)) {
            revokedTargetKeys.add(tk);
            if (connId) revokedConnectionIds.add(connId);
          }
          nextKnown.set(tk, {
            displayName: typeof item.displayName === 'string' && item.displayName ? item.displayName : undefined,
            connectionState: typeof item.connectionState === 'string'
              ? item.connectionState
              : (typeof item.state === 'string' ? item.state : null),
            authState,
            runtimeState,
            linkState,
          });
        }
      }
      if (hasConnectionsList) {
        for (const item of snapshot.connections as Array<Record<string, unknown>>) {
          if (!item || typeof item !== 'object' || item.kind === 'local') continue;
          const connId = typeof item.connectionId === 'string' && item.connectionId ? item.connectionId : null;
          if (connId) savedConnectionIds.add(connId);
          const tk = typeof item.targetKey === 'string' && item.targetKey ? item.targetKey : null;
          const authState = typeof item.authState === 'string' ? item.authState : null;
          const runtimeState = typeof item.runtimeState === 'string' ? item.runtimeState : null;
          const linkState = typeof item.linkState === 'string' ? item.linkState : null;
          if (isRevokedOrSignedOut(authState)) {
            if (tk) revokedTargetKeys.add(tk);
            if (connId) revokedConnectionIds.add(connId);
          }
          if (tk) {
            savedTargetKeys.add(tk);
            const existingMeta = nextKnown.get(tk);
            nextKnown.set(tk, {
              displayName: existingMeta?.displayName ?? (typeof item.displayName === 'string' && item.displayName ? item.displayName : undefined),
              connectionState: existingMeta?.connectionState ?? (typeof item.connectionState === 'string' ? item.connectionState : null),
              authState: existingMeta?.authState ?? authState,
              runtimeState: existingMeta?.runtimeState ?? runtimeState,
              linkState: existingMeta?.linkState ?? linkState,
            });
          }
        }
      }
      this.knownCloudTargets.clear();
      for (const [tk, meta] of nextKnown.entries()) this.knownCloudTargets.set(tk, meta);
      for (const [cachedKey, cachedSnap] of [...this.lastRemoteSnapshots.entries()]) {
        const cachedConnId = cachedSnap.target?.connectionId ?? null;
        const revoked = revokedTargetKeys.has(cachedKey)
          || Boolean(cachedConnId && revokedConnectionIds.has(cachedConnId));
        const stillSaved = hasTargetsList
          ? savedTargetKeys.has(cachedKey)
          : (savedTargetKeys.has(cachedKey)
            || Boolean(cachedConnId && savedConnectionIds.has(cachedConnId)));
        if (revoked || !stillSaved) {
          this.lastRemoteSnapshots.delete(cachedKey);
          evictedRemoteSnapshot = true;
        }
      }
    } else if (snapshot.signedIn === false) {
      for (const [cachedKey, cachedSnap] of [...this.lastRemoteSnapshots.entries()]) {
        if (cachedSnap.hostKind === 'primary-cloud' || cachedSnap.target?.kind === 'primary-cloud') {
          this.lastRemoteSnapshots.delete(cachedKey);
          this.knownCloudTargets.delete(cachedKey);
          evictedRemoteSnapshot = true;
        }
      }
    }
    const nextDevices: CloudDeviceSummary[] | undefined = snapshot.signedIn === false
      ? []
      : Array.isArray(snapshot.devices)
        ? (snapshot.devices as Array<Record<string, unknown>>)
            .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
            .map((d) => ({
              deviceId: typeof d.deviceId === 'string' ? d.deviceId : (typeof d.id === 'string' ? d.id : ''),
              machineId: typeof d.machineId === 'string' ? d.machineId : null,
              name: typeof d.name === 'string' ? d.name : (typeof d.displayName === 'string' ? d.displayName : ''),
              platform: typeof d.platform === 'string' ? d.platform : null,
              online: d.online === true || d.status === 'online',
            }))
            .filter((d) => Boolean(d.deviceId || d.machineId || d.name))
        : undefined;
    const pickNonSentinelId = (val: unknown): string | null => {
      if (typeof val !== 'string') return null;
      const clean = val.trim();
      return clean && clean !== 'local' ? clean : null;
    };
    const currentDevice = Array.isArray(snapshot.devices)
      ? (snapshot.devices as Array<Record<string, unknown>>)
        .find((d) => d && typeof d === 'object' && (d.current === true || d.isCurrent === true))
      : undefined;
    const nextSelfMachineId = pickNonSentinelId(snapshot.selfMachineId)
      ?? pickNonSentinelId(currentDevice?.machineId)
      ?? null;
    const localTarget = Array.isArray(snapshot.targets)
      ? (snapshot.targets as Array<Record<string, unknown>>)
        .find((t) => t && typeof t === 'object' && t.kind === 'local')
      : undefined;
    const nextLocalNodeId = pickNonSentinelId(snapshot.localNodeId)
      ?? pickNonSentinelId(localTarget?.nodeId)
      ?? null;
    this.setState((prev) => ({
      ...prev,
      switchingBotIds: nextSwitching,
      ...(nextDevices !== undefined ? { cloudDevices: nextDevices } : {}),
      ...(nextSelfMachineId ? { selfMachineId: nextSelfMachineId } : {}),
      ...(nextLocalNodeId ? { localNodeId: nextLocalNodeId } : {}),
    }));
    if (this.started) {
      this.ensureRegistrySubscription();
      // The cloud renderer consumes the same IPC event and updates the
      // registry. Wait for all subscribers before inspecting its generation.
      queueMicrotask(() => {
        if (!this.started) return;
        this.ensureRegistrySubscription();
        const previous = this.sseStreamsByKey;
        const desired = this.buildSseHostTargets();
        const changed = desired.some((row) => (
          previous.get(row.id)?.streamKey !== row.streamKey
          || previous.get(row.id)?.client !== row.client
        )) || previous.size !== desired.length;
        if (changed) this.syncSseStreams();
        const trigger = typeof snapshot.trigger === 'string' ? snapshot.trigger : '';
        if (evictedRemoteSnapshot || changed || /^(?:account:|auth:|transfer:(?:COMPLETED|FORKED|RETURNED|ROLLED_BACK))/.test(trigger)) {
          void this.refresh();
        }
      });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // Subscribe to EnvironmentRegistry BEFORE the initial fetch so late or
    // concurrent registrations reconcile immediately without a race gap.
    this.ensureRegistrySubscription();
    const cloudV2 = getCloudV2Bridge();
    if (cloudV2) {
      if (typeof cloudV2.onStateChanged === 'function') {
        const unsub = cloudV2.onStateChanged((next) => this.applyCloudV2State(next));
        this.unsubCloudState = typeof unsub === 'function' ? unsub : null;
      }
      if (typeof cloudV2.getState === 'function') {
        void Promise.resolve(cloudV2.getState())
          .then((snap) => this.applyCloudV2State(snap))
          .catch(() => { /* Keep local bots running when cloudV2 state probe fails. */ });
      }
    }
    void this.refresh();
    this.syncSseStreams();
  }

  stop(): void {
    this.started = false;
    this.refreshGen += 1;
    this.cloudStateSeq = -1;
    this.peerBotHydrateGen += 1;
    for (const timerId of this.peerBotHydrateTimers.values()) {
      clearTimeout(timerId);
    }
    this.peerBotHydrateTimers.clear();
    this.hydratedPeerBotIds.clear();
    this.hydratingPeerBotIds.clear();
    this.peerBotHydrateAttempts.clear();
    this.scheduleInboxRefresh(null);
    this.closeAllSseStreams();
    this.unsubRegistry?.();
    this.unsubRegistry = null;
    this.subscribedRegistry = null;
    this.lastRegistryRefreshSig = '';
    this.unsubCloudState?.();
    this.unsubCloudState = null;
    this.wakeInFlightByKey.clear();
    if (this.refreshTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (typeof window !== 'undefined') {
      for (const timerId of this.toastTimers.values()) {
        window.clearTimeout(timerId);
      }
    }
    this.toastTimers.clear();
    this.deletedBotTimestamps.clear();
    this.lastRemoteSnapshots.clear();
    this.knownCloudTargets.clear();
    clearBotTargetKeys();
  }

  applyReconcileSummary(summary: BotReconcileSummary): BotRecord | null {
    const cleanId = String(summary?.botId || '').trim();
    if (!cleanId) return null;
    const prevBot = this.state.bots.find((b) => b.id === cleanId) ?? null;
    if (!prevBot) return null;

    const nextHostKind: BotHostKind = summary.activeHostKind ?? prevBot.activeHostKind ?? 'local';
    const nextSpaceId = nextHostKind === 'local'
      ? null
      : (summary.spaceId !== undefined ? summary.spaceId : (prevBot.spaceId ?? null));
    const draftCount = normalizeNonNegativeCount(summary.pendingDraftCount) ?? prevBot.pendingDraftCount ?? 0;
    const conflictCount = normalizeNonNegativeCount(summary.pendingConflictCount) ?? prevBot.pendingConflictCount ?? 0;
    const outboundCount = normalizeNonNegativeCount(summary.pendingReconcileOutboundCount)
      ?? prevBot.pendingReconcileOutboundCount
      ?? 0;
    const checkpointAt = summary.lastConfirmedCheckpointAtMs !== undefined
      ? summary.lastConfirmedCheckpointAtMs
      : (prevBot.lastConfirmedCheckpointAtMs ?? null);
    const resolvedHostState = normalizeHostState(summary.hostState)
      ?? ((draftCount > 0 || conflictCount > 0 || outboundCount > 0) ? 'reconcile_pending' : (normalizeHostState(prevBot.hostState) ?? 'active'));

    const summaryEpoch = typeof summary.placementEpoch === 'number' && Number.isFinite(summary.placementEpoch)
      ? Math.max(0, Math.floor(summary.placementEpoch))
      : undefined;
    const updatedBot: BotRecord = {
      ...prevBot,
      activeHostKind: nextHostKind,
      spaceId: nextSpaceId,
      ...(summaryEpoch !== undefined ? { placementEpoch: summaryEpoch } : {}),
      ...(summary.retired === true ? { retired: true } : {}),
      target: resolveBotTargetRef({ ...prevBot, activeHostKind: nextHostKind, spaceId: nextSpaceId }),
      hostState: resolvedHostState ?? 'active',
      pendingDraftCount: draftCount,
      pendingConflictCount: conflictCount,
      pendingReconcileOutboundCount: outboundCount,
      lastConfirmedCheckpointAtMs: checkpointAt,
      ...(summary.activeRawSessionId ? { activeRawSessionId: summary.activeRawSessionId } : {}),
    };

    if (summaryEpoch !== undefined && summaryEpoch < resolveBotEpoch(prevBot)) {
      return prevBot;
    }

    if (isRetiredBot(updatedBot)) {
      bindBotTargetKey(cleanId, null);
      this.setState((prev) => {
        const nextChatsByBot = { ...prev.chatsByBot };
        delete nextChatsByBot[cleanId];
        const nextNeedsYou = { ...prev.needsYou };
        delete nextNeedsYou[cleanId];
        return {
          ...prev,
          bots: prev.bots.filter((item) => item.id !== cleanId),
          chatsByBot: nextChatsByBot,
          needsYou: nextNeedsYou,
        };
      });
      return null;
    }

    this.setState((prev) => ({
      ...prev,
      bots: prev.bots.map((item) => (item.id === cleanId ? updatedBot : item)),
    }));
    return updatedBot;
  }

  // A snooze can expire with no subsequent write or SSE event.
  private scheduleInboxRefresh(inMs: number | null): void {
    if (typeof window === 'undefined') return;
    if (this.inboxTimer !== null) window.clearTimeout(this.inboxTimer);
    this.inboxTimer = null;
    if (!this.started || inMs === null) return;
    this.inboxTimer = window.setTimeout(() => {
      this.inboxTimer = null;
      this.handleSseChange({ kinds: ['items'] });
    }, Math.min(inMs, 2_147_483_647));
  }

  private handleSseChange(scope: BotChangeScope): void {
    if (scope.botIds && scope.botIds.length > 0) {
      for (const id of scope.botIds) {
        this.hydratedPeerBotIds.delete(id);
        this.peerBotHydrateAttempts.delete(id);
      }
    } else if (!scope.kinds || scope.kinds.some((k) => k === 'bots' || k === 'roster' || k === 'chats')) {
      this.peerBotHydrateGen += 1;
      for (const timerId of this.peerBotHydrateTimers.values()) {
        clearTimeout(timerId);
      }
      this.peerBotHydrateTimers.clear();
      this.hydratedPeerBotIds.clear();
      this.hydratingPeerBotIds.clear();
      this.peerBotHydrateAttempts.clear();
    }
    if (scope.needsYou) this.scheduleInboxRefresh(scope.needsYou.staleInMs ?? null);
    const kinds = scope.kinds ?? [];
    const itemsOnly = kinds.length === 1 && kinds[0] === 'items' && Boolean(scope.needsYou);
    let needsYouChanged = false;
    this.setState((prev) => {
      let nextBots = prev.bots;
      let nextNeedsYou = prev.needsYou;
      if (scope.needsYou) {
        const counts = scope.needsYou.counts ?? {};
        const scopeTargetKey = typeof scope.targetKey === 'string' && scope.targetKey.trim()
          ? scope.targetKey.trim()
          : (scope.hostKind === 'local' ? 'local' : null);
        const isOwnedByScope = (bot: BotRecord): boolean => {
          if (!scopeTargetKey) return false;
          const botRef = resolveBotTargetRef(bot);
          if (scopeTargetKey === 'local') return botRef.kind === 'local';
          return botRef.targetKey === scopeTargetKey;
        };
        const botById = new Map(prev.bots.map((b) => [b.id, b]));
        if (scopeTargetKey) {
          nextNeedsYou = { ...prev.needsYou };
          for (const id of Object.keys(prev.needsYou)) {
            const existingBot = botById.get(id);
            if (!existingBot || !isOwnedByScope(existingBot)) continue;
            if (!scope.botIds?.length || scope.botIds.includes(id)) {
              delete nextNeedsYou[id];
            }
          }
          for (const [id, count] of Object.entries(counts)) {
            const existingBot = botById.get(id);
            if (!existingBot || !isOwnedByScope(existingBot)) continue;
            nextNeedsYou[id] = count;
          }
        } else {
          nextNeedsYou = prev.needsYou;
        }
        const prevKeys = Object.keys(prev.needsYou);
        const nextKeys = Object.keys(nextNeedsYou);
        if (prevKeys.length !== nextKeys.length || nextKeys.some((id) => prev.needsYou[id] !== nextNeedsYou[id])) {
          needsYouChanged = true;
        }
        let botsChanged = false;
        const mapped = prev.bots.map((bot) => {
          if (!isOwnedByScope(bot)) return bot;
          const hasBotCount = Object.prototype.hasOwnProperty.call(counts, bot.id);
          const targeted = !scope.botIds?.length || scope.botIds.includes(bot.id);
          if (!hasBotCount && !targeted) return bot;
          const nextCount = hasBotCount ? (counts[bot.id] ?? 0) : 0;
          const updated = reconcileBotWithNeedsYou(bot, nextCount);
          if (updated !== bot) botsChanged = true;
          return updated;
        });
        if (botsChanged) {
          nextBots = mapped;
          needsYouChanged = true;
        }
      }
      return {
        ...prev,
        changeSeq: prev.changeSeq + 1,
        lastChangeScope: scope,
        ...(nextBots !== prev.bots ? { bots: nextBots } : {}),
        ...(scope.needsYou
          ? { needsYou: nextNeedsYou, needsYouAt: scope.needsYou.at, needsYouStaleInMs: scope.needsYou.staleInMs ?? null }
          : {}),
      };
    });
    for (const listener of [...this.changeListeners]) {
      try { listener(scope); } catch (err) { console.warn('[dsh-bots] Change listener failed', err); }
    }
    if (!itemsOnly || needsYouChanged) this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (typeof window === 'undefined') { void this.refresh(); return; }
    if (this.refreshTimer !== null) return;
    this.refreshTimer = window.setTimeout(() => { this.refreshTimer = null; void this.refresh(); }, 45);
  }

  async refresh(): Promise<void> {
    this.ensureRegistrySubscription();
    const startVersion = this.editVersion;
    const gen = ++this.refreshGen;
    this.setState({ loading: true, error: null });
    try {
      const allRemoteTargets = registeredBotTargets();
      const activeRemoteTargets: typeof allRemoteTargets = [];
      const dormantRemoteTargets: typeof allRemoteTargets = [];
      for (const remote of allRemoteTargets) {
        const targets = isBotTargetActiveForPolling(remote) ? activeRemoteTargets : dormantRemoteTargets;
        targets.push(remote);
      }
      const allRemoteKeys = new Set(allRemoteTargets.map((remote) => remote.targetKey));
      const localPromise = callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, { hostKind: 'local', targetKey: 'local' });
      const remotePromises = activeRemoteTargets.map((remote) => (
        callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, { hostKind: remote.kind, targetKey: remote.targetKey, spaceId: remote.spaceId })
          .then((payload) => ({ remote, payload, error: null as string | null }))
          .catch((err) => ({
            remote,
            payload: null as BotListPayload | null,
            error: err instanceof Error ? err.message : String(err ?? 'Remote sync failed'),
          }))
      ));
      const [localPayload, ...remoteResults] = await Promise.all([localPromise, ...remotePromises]);
      if (gen !== this.refreshGen) return;
      if (startVersion !== this.editVersion) { this.scheduleRefresh(); return; }
      const snapshots: HostBotSnapshot[] = [{ hostKind: 'local', spaceId: null, payload: localPayload }];
      const nextRemoteHealth: Record<string, RemoteTargetHealth> = {};
      const now = Date.now();
      for (const { remote, payload, error } of remoteResults) {
        const prevHealth = this.state.remoteTargetHealth[remote.targetKey];
        if (payload) {
          const snap: HostBotSnapshot = { hostKind: remote.kind, spaceId: remote.spaceId, target: remote, payload };
          this.lastRemoteSnapshots.set(remote.targetKey, snap);
          snapshots.push(snap);
          nextRemoteHealth[remote.targetKey] = {
            targetKey: remote.targetKey,
            kind: remote.kind,
            displayName: remote.displayName ?? prevHealth?.displayName ?? remote.targetKey,
            spaceId: remote.spaceId ?? null,
            offline: false,
            lastSyncedAt: now,
            error: null,
            authState: remote.authState,
            runtimeState: remote.runtimeState,
            linkState: remote.linkState,
            uxState: remote.uxState,
          };
        } else {
          const reconnectingUx = deriveTargetUxState({
            authState: remote.authState,
            runtimeState: remote.runtimeState,
            linkState: LINK_STATES.RECONNECTING,
          }) as TargetUxState;
          nextRemoteHealth[remote.targetKey] = {
            targetKey: remote.targetKey,
            kind: remote.kind,
            displayName: remote.displayName ?? prevHealth?.displayName ?? remote.targetKey,
            spaceId: remote.spaceId ?? null,
            offline: true,
            lastSyncedAt: prevHealth?.lastSyncedAt ?? null,
            error: error ?? 'Remote target unavailable',
            authState: remote.authState,
            runtimeState: remote.runtimeState,
            linkState: LINK_STATES.RECONNECTING,
            uxState: reconnectingUx,
          };
          const cached = this.lastRemoteSnapshots.get(remote.targetKey);
          const fallbackBots = cached?.payload.bots
            ?? this.state.bots.filter((bot) => (bot.target?.targetKey ?? getBotTargetKey(bot.id)) === remote.targetKey);
          if (fallbackBots.length > 0) {
            const offlineBots: BotRecord[] = fallbackBots.map((bot) => ({
              ...bot,
              disconnected: true,
              dotState: 'disconnected',
            }));
            snapshots.push({
              hostKind: remote.kind,
              spaceId: remote.spaceId,
              target: remote,
              payload: {
                ...(cached?.payload ?? {}),
                bots: offlineBots,
              },
            });
          }
        }
      }
      // Dormant official cloud targets (sleeping/warming/reconnecting) are NOT polled
      // with bots.list; keep cached bots visible calmly without stamping disconnected.
      for (const remote of dormantRemoteTargets) {
        const prevHealth = this.state.remoteTargetHealth[remote.targetKey];
        const isLinkDown = remote.linkState === LINK_STATES.OFFLINE;
        nextRemoteHealth[remote.targetKey] = {
          targetKey: remote.targetKey,
          kind: remote.kind,
          displayName: remote.displayName ?? prevHealth?.displayName ?? remote.targetKey,
          spaceId: remote.spaceId ?? null,
          offline: isLinkDown,
          lastSyncedAt: prevHealth?.lastSyncedAt ?? null,
          error: null,
          authState: remote.authState,
          runtimeState: remote.runtimeState,
          linkState: remote.linkState,
          uxState: remote.uxState,
        };
        const cached = this.lastRemoteSnapshots.get(remote.targetKey);
        const fallbackBots = cached?.payload.bots
          ?? this.state.bots.filter((bot) => (bot.target?.targetKey ?? getBotTargetKey(bot.id)) === remote.targetKey);
        if (fallbackBots.length > 0) {
          const calmBots: BotRecord[] = fallbackBots.map((bot) => ({
            ...bot,
            disconnected: false,
            dotState: bot.dotState === 'disconnected' ? 'idle' : bot.dotState,
          }));
          snapshots.push({
            hostKind: remote.kind,
            spaceId: remote.spaceId,
            target: remote,
            payload: {
              ...(cached?.payload ?? {}),
              bots: calmBots,
            },
          });
        }
      }
      // Preserve cached remote snapshots read-only across full transient disconnects
      // (when a saved target is Reconnecting/Degraded/Disconnected or temporarily unregistered);
      // snapshots are evicted on auth_expired, explicit logout, or target removal in applyCloudV2State().
      for (const [cachedKey, cachedSnap] of [...this.lastRemoteSnapshots.entries()]) {
        if (allRemoteKeys.has(cachedKey)) continue;
        const prevHealth = this.state.remoteTargetHealth[cachedKey];
        const knownMeta = this.knownCloudTargets.get(cachedKey);
        const liveClient = getSharedEnvRegistry()?.get(cachedKey) ?? null;
        const liveAxes = liveClient ? readClientTargetAxes(liveClient) : null;
        if (
          liveAxes?.authState === AUTH_STATES.AUTH_EXPIRED
          || liveAxes?.authState === AUTH_STATES.SIGNED_OUT
          || knownMeta?.authState === AUTH_STATES.AUTH_EXPIRED
          || knownMeta?.authState === AUTH_STATES.SIGNED_OUT
        ) {
          this.lastRemoteSnapshots.delete(cachedKey);
          this.knownCloudTargets.delete(cachedKey);
          continue;
        }
        const isDormant = knownMeta?.runtimeState === RUNTIME_STATES.SLEEPING
          || knownMeta?.runtimeState === RUNTIME_STATES.WARMING
          || knownMeta?.connectionState === 'Sleeping'
          || knownMeta?.connectionState === 'Warming';
        const uxAxes = {
          authState: knownMeta?.authState ?? AUTH_STATES.AUTHENTICATED,
          runtimeState: knownMeta?.runtimeState ?? (knownMeta?.connectionState === 'Sleeping'
            ? RUNTIME_STATES.SLEEPING
            : (knownMeta?.connectionState === 'Warming' ? RUNTIME_STATES.WARMING : RUNTIME_STATES.UNKNOWN)),
          linkState: knownMeta?.linkState ?? (isDormant ? LINK_STATES.ONLINE : LINK_STATES.RECONNECTING),
        };
        nextRemoteHealth[cachedKey] = {
          targetKey: cachedKey,
          kind: cachedSnap.hostKind,
          displayName: knownMeta?.displayName ?? cachedSnap.target?.displayName ?? prevHealth?.displayName ?? cachedKey,
          spaceId: cachedSnap.spaceId ?? null,
          offline: !isDormant,
          lastSyncedAt: prevHealth?.lastSyncedAt ?? null,
          error: isDormant ? null : (knownMeta?.connectionState || prevHealth?.error || 'Remote target disconnected'),
          authState: uxAxes.authState as TargetAuthState,
          runtimeState: uxAxes.runtimeState as TargetRuntimeState,
          linkState: uxAxes.linkState as TargetLinkState,
          uxState: deriveTargetUxState(uxAxes) as TargetUxState,
        };
        const fallbackBots = cachedSnap.payload.bots ?? [];
        if (fallbackBots.length > 0) {
          const projectedFallbackBots: BotRecord[] = isDormant
            ? fallbackBots.map((bot) => ({
              ...bot,
              disconnected: false,
              dotState: bot.dotState === 'disconnected' ? 'idle' : bot.dotState,
            }))
            : fallbackBots.map((bot) => ({
              ...bot,
              disconnected: true,
              dotState: 'disconnected',
            }));
          snapshots.push({
            hostKind: cachedSnap.hostKind,
            spaceId: cachedSnap.spaceId ?? null,
            target: cachedSnap.target,
            payload: {
              ...cachedSnap.payload,
              bots: projectedFallbackBots,
            },
          });
        }
      }
      const pickNonSentinelId = (val: unknown): string | null => {
        if (typeof val !== 'string') return null;
        const clean = val.trim();
        return clean && clean !== 'local' ? clean : null;
      };
      const localMachineId = pickNonSentinelId(localPayload.selfMachineId);
      const nextLocalNodeId = pickNonSentinelId(localPayload.localNodeId);
      const effectiveSelfMachineId = localMachineId ?? this.state.selfMachineId;
      const merged = snapshots.length > 1
        ? mergeHostBotLists(snapshots, { selfMachineId: effectiveSelfMachineId })
        : localPayload;
      this.setState((prev) => ({
        ...prev,
        remoteTargetHealth: nextRemoteHealth,
        ...(localMachineId ? { selfMachineId: localMachineId } : {}),
        ...(nextLocalNodeId ? { localNodeId: nextLocalNodeId } : {}),
      }));
      this.applyListPayload(merged);
    } catch (err) {
      if (gen !== this.refreshGen) return;
      this.setState({ loading: false, loaded: true, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private applyListPayload(payload: BotListPayload): void {
    const prevById = new Map(this.state.bots.map((b) => [b.id, b]));
    const winners = new Map<string, BotRecord>();
    for (const bot of payload.bots ?? []) {
      if (!bot?.id || this.deletingBotIds.has(bot.id)) continue;
      const botEpoch = resolveBotEpoch(bot);
      const normalizedBot: BotRecord = botEpoch >= 1 && bot.placementEpoch !== botEpoch
        ? { ...bot, placementEpoch: botEpoch }
        : bot;
      const existing = winners.get(bot.id);
      if (!existing || compareBotCandidates(normalizedBot, existing) > 0) {
        const prev = prevById.get(bot.id);
        const sameEpoch = Boolean(prev && resolveBotEpoch(prev) === botEpoch);
        const isPeer = isBotLivePeer(normalizedBot);
        const pickKnown = <K extends keyof BotRecord>(key: K, treatNullAsMissing = false): BotRecord[K] => {
          const nextVal = normalizedBot[key];
          if (!isPeer || !prev) return nextVal;
          if (nextVal === undefined) return prev[key];
          if (treatNullAsMissing && (nextVal === null || nextVal === '')) return prev[key];
          return nextVal;
        };
        const mergedBot: BotRecord = sameEpoch && prev && !isRetiredBot(normalizedBot)
          ? {
            ...normalizedBot,
            ...(isPeer ? {
              avatar: pickKnown('avatar', true),
              avatarColor: pickKnown('avatarColor', true),
              description: pickKnown('description', true),
              purpose: pickKnown('purpose', true),
              activityLine: pickKnown('activityLine'),
              dotState: pickKnown('dotState'),
              chatDotState: pickKnown('chatDotState'),
              lastActiveAt: pickKnown('lastActiveAt', true),
              chatSessionId: pickKnown('chatSessionId', true),
              homeSessionId: pickKnown('homeSessionId', true),
              activeRawSessionId: pickKnown('activeRawSessionId', true),
              agent: pickKnown('agent', true),
              model: pickKnown('model', true),
              reasoningEffort: pickKnown('reasoningEffort', true),
              permissionMode: pickKnown('permissionMode', true),
            } : {}),
            hostState: normalizedBot.hostState !== undefined ? normalizedBot.hostState : prev.hostState,
            pendingDraftCount: normalizedBot.pendingDraftCount !== undefined ? normalizedBot.pendingDraftCount : prev.pendingDraftCount,
            pendingConflictCount: normalizedBot.pendingConflictCount !== undefined ? normalizedBot.pendingConflictCount : prev.pendingConflictCount,
            pendingReconcileOutboundCount: normalizedBot.pendingReconcileOutboundCount !== undefined
              ? normalizedBot.pendingReconcileOutboundCount
              : prev.pendingReconcileOutboundCount,
            lastConfirmedCheckpointAtMs: normalizedBot.lastConfirmedCheckpointAtMs !== undefined
              ? normalizedBot.lastConfirmedCheckpointAtMs
              : prev.lastConfirmedCheckpointAtMs,
          }
          : normalizedBot;
        winners.set(bot.id, mergedBot);
      }
    }
    const visibleBots = projectBotSnapshots([...winners.values()]);
    const visibleById = new Map(visibleBots.map((b) => [b.id, b]));
    const sortedBots = sortBotsBySidebarOrder(visibleBots) as BotRecord[];

    const nextBindings = new Map<string, BotTargetBinding>();
    for (const bot of sortedBots) {
      const targetRef = resolveBotTargetRef(bot);
      if (targetRef.kind === 'local') {
        nextBindings.set(bot.id, 'local');
      } else if (isRealTargetKey(targetRef.targetKey)) {
        nextBindings.set(bot.id, { kind: 'remote', targetKey: targetRef.targetKey });
      } else {
        nextBindings.set(bot.id, 'unresolved');
      }
    }
    replaceBotTargetBindings(nextBindings);

    const rawNeeds = extractNeedsYou(payload);
    const filteredNeedsCounts: Record<string, number> = {};
    for (const [id, count] of Object.entries(rawNeeds.counts)) {
      if (visibleById.has(id)) filteredNeedsCounts[id] = count;
    }
    const needs = { ...rawNeeds, counts: filteredNeedsCounts };
    this.scheduleInboxRefresh(needs.staleInMs);
    const sidebarProjectsFirst = payload.sidebarProjectsFirst ?? this.state.sidebarProjectsFirst;
    syncProjectsFirstAttribute(sidebarProjectsFirst);
    const incomingChatsMap = payload.chatsByBot ? normalizeChatsMap(payload.chatsByBot) : this.state.chatsByBot;
    const chatsMap: Record<string, BotChatTree> = {};
    for (const bot of sortedBots) {
      if (incomingChatsMap[bot.id]) {
        chatsMap[bot.id] = incomingChatsMap[bot.id];
      } else if (isBotLivePeer(bot) && this.state.chatsByBot[bot.id]) {
        chatsMap[bot.id] = this.state.chatsByBot[bot.id];
      }
    }
    /** @type {Array<{ sessionId: string; bot: BotRecord }>} */
    const sessionsToResync: Array<{ sessionId: string; bot: BotRecord }> = [];
    const seenResyncIds = new Set<string>();
    const queueResync = (sessionId: string | null | undefined, bot: BotRecord | undefined) => {
      const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!cleanId || !bot || seenResyncIds.has(cleanId)) return;
      seenResyncIds.add(cleanId);
      sessionsToResync.push({ sessionId: cleanId, bot });
    };
    this.setState((prev) => {
      let nextBanner = prev.offlineActiveBotBanner;
      let nextActiveBotId = prev.activeBotId;
      let nextActiveSessionId = prev.activeSessionId;

      if (nextBanner) {
        const restoredBot = visibleById.get(nextBanner.botId);
        if (restoredBot) {
          const recoveredSessionId = nextBanner.sessionId
            ?? prev.activeSessionId
            ?? resolveBotUiSessionId(restoredBot, resolveKnownBotSession(restoredBot));
          queueResync(recoveredSessionId, restoredBot);
          nextBanner = null;
          if (!prev.activeGroupId && (!prev.activeBotId || prev.activeBotId === restoredBot.id)) {
            nextActiveBotId = restoredBot.id;
            nextActiveSessionId = recoveredSessionId;
          }
        }
      } else if (prev.activeBotId && !visibleById.has(prev.activeBotId) && !this.deletingBotIds.has(prev.activeBotId)) {
        const prevActiveBot = prevById.get(prev.activeBotId);
        if (prevActiveBot && isBotLivePeer(prevActiveBot)) {
          nextBanner = {
            botId: prevActiveBot.id,
            name: prevActiveBot.name || prevActiveBot.id,
            originMachineId: prevActiveBot.originMachineId ?? '',
            originHostName: prevActiveBot.originHostName ?? prevActiveBot.hostName ?? '',
            sessionId: prev.activeSessionId ?? prevActiveBot.chatSessionId ?? prevActiveBot.homeSessionId ?? null,
          };
        }
      }

      // Also resync any currently open remote/peer bot session if the peer reconnected
      // without waiting for an offlineActiveBotBanner round-trip.
      const activeBotRecord = (nextActiveBotId ? visibleById.get(nextActiveBotId) : undefined)
        ?? (nextActiveSessionId ? buildBotSessionIndex(sortedBots, chatsMap).get(nextActiveSessionId) : undefined);
      if (activeBotRecord && isBotLivePeer(activeBotRecord)) {
        const activeSid = nextActiveSessionId
          ?? resolveBotUiSessionId(activeBotRecord, resolveKnownBotSession(activeBotRecord));
        queueResync(activeSid, activeBotRecord);
      }

      const pickNonSentinelId = (val: unknown): string | null => {
        if (typeof val !== 'string') return null;
        const clean = val.trim();
        return clean && clean !== 'local' ? clean : null;
      };
      const payloadMachineId = pickNonSentinelId(payload.selfMachineId);
      const payloadLocalNodeId = pickNonSentinelId(payload.localNodeId);
      return {
        ...prev,
        loaded: true, loading: false, error: null,
        bots: sortedBots,
        groups: Array.isArray(payload.groups) ? payload.groups : prev.groups,
        chatsByBot: chatsMap,
        models: payload.models ? modelChoices(payload.models) : prev.models,
        needsYou: needs.counts, needsYouAt: needs.at, needsYouStaleInMs: needs.staleInMs,
        ...(payloadMachineId ? { selfMachineId: payloadMachineId } : {}),
        ...(payloadLocalNodeId ? { localNodeId: payloadLocalNodeId } : {}),
        botsEnabled: payload.botsEnabled ?? prev.botsEnabled,
        skipNewHomeChatConfirm: payload.skipNewHomeChatConfirm ?? prev.skipNewHomeChatConfirm,
        hideBotCreatedWorkspaces: payload.hideBotCreatedWorkspaces ?? prev.hideBotCreatedWorkspaces,
        botSidebarView: payload.botSidebarView ? (normalizeBotSidebarView(payload.botSidebarView) as BotSidebarView) : prev.botSidebarView,
        sidebarBotsHeight: payload.sidebarBotsHeight !== undefined ? normalizeSidebarBotsHeight(payload.sidebarBotsHeight) : prev.sidebarBotsHeight,
        sidebarProjectsFirst,
        petBotId: payload.petBotId !== undefined ? payload.petBotId : prev.petBotId,
        offlineActiveBotBanner: nextBanner,
        activeBotId: nextActiveBotId,
        activeSessionId: nextActiveSessionId,
      };
    });
    for (const { sessionId, bot } of sessionsToResync) {
      this.host.resyncSession?.(sessionId, {
        botId: bot.id,
        botName: bot.name,
        owner: 'dsh-bots:home',
        hostKind: bot.activeHostKind,
        target: bot.target,
        spaceId: bot.spaceId ?? null,
        cwd: bot.workspacePath ?? null,
        shareSource: bot.shareSource ?? null,
        originMachineId: bot.originMachineId ?? null,
        originDeviceId: bot.originDeviceId ?? null,
        originHostName: bot.originHostName ?? null,
        originPlatform: bot.originPlatform ?? null,
      });
    }
    this.scheduleIncompletePeerBotsHydration(sortedBots);
  }

  private isBotTargetActive(bot: BotRecord): boolean {
    const ref = resolveBotTargetRef(bot);
    if (ref.kind === 'local') return true;
    if (!isRealTargetKey(ref.targetKey)) return false;
    const client = getSharedEnvRegistry()?.get(ref.targetKey);
    if (!client) return false;
    const axes = readClientTargetAxes(client);
    return isBotTargetActiveForPolling({
      ...axes,
      available: client.targetRef?.available,
    });
  }

  private scheduleIncompletePeerBotsHydration(bots: readonly BotRecord[]): void {
    for (const bot of bots) {
      if (!isBotLivePeer(bot) || !bot.id || !this.isBotTargetActive(bot)) continue;
      const missingAvatar = !bot.avatar;
      const missingSessions = !bot.chatSessionId && !bot.homeSessionId;
      if (!missingAvatar && !missingSessions) continue;
      if (this.hydratedPeerBotIds.has(bot.id) || this.hydratingPeerBotIds.has(bot.id)) continue;
      this.hydratingPeerBotIds.add(bot.id);
      void this.hydratePeerBotDetails(bot);
    }
  }

  private async hydratePeerBotDetails(bot: BotRecord): Promise<void> {
    const botId = bot.id;
    const gen = this.peerBotHydrateGen;
    try {
      const ref = resolveBotTargetRef(bot);
      const res = await callBotRpc<{ bot?: BotRecord } | BotRecord>(
        'bots.get',
        { botId },
        { botId, hostKind: bot.activeHostKind ?? ref.kind, targetKey: ref.targetKey, spaceId: ref.spaceId },
      );
      if (!this.started || gen !== this.peerBotHydrateGen) return;
      const raw = (res && typeof res === 'object' && 'bot' in res && res.bot ? res.bot : res) as BotRecord | null;
      if (!raw || typeof raw !== 'object') return;
      this.hydratedPeerBotIds.add(botId);
      this.peerBotHydrateAttempts.delete(botId);
      const effectiveSpaceId = bot.spaceId ?? this.state.accountHubSpaceId ?? null;
      const {
        target: _ignoredTarget,
        placement: _ignoredPlacement,
        hostId: _ignoredHostId,
        activeHostId: _ignoredActiveHostId,
        activeHostKind: _ignoredActiveHostKind,
        hostKind: _ignoredHostKind,
        ...safeRaw
      } = raw as BotRecord & { hostKind?: unknown };
      const projectedPatch: Partial<BotRecord> = {
        ...safeRaw,
        id: botId,
        activeHostKind: bot.activeHostKind ?? 'peer-device',
        ...(bot.target !== undefined ? { target: bot.target } : {}),
        ...(bot.hostId !== undefined ? { hostId: bot.hostId } : {}),
        ...(bot.activeHostId !== undefined ? { activeHostId: bot.activeHostId } : {}),
        ...(bot.placement !== undefined ? { placement: bot.placement } : {}),
        spaceId: effectiveSpaceId,
        shareSource: bot.shareSource ?? safeRaw.shareSource ?? 'live-peer',
        originMachineId: bot.originMachineId ?? safeRaw.originMachineId,
        originDeviceId: bot.originDeviceId ?? safeRaw.originDeviceId,
        originHostName: bot.originHostName ?? safeRaw.originHostName,
        originPlatform: bot.originPlatform ?? safeRaw.originPlatform,
      };
      this.setState((prev) => {
        if (!prev.bots.some((entry) => entry.id === botId)) return prev;
        return {
          ...prev,
          bots: prev.bots.map((entry) => (entry.id === botId ? mergeHydratedPeerBot(entry, projectedPatch) : entry)),
        };
      });
    } catch {
      if (!this.started || gen !== this.peerBotHydrateGen) return;
      const attempts = (this.peerBotHydrateAttempts.get(botId) ?? 0) + 1;
      this.peerBotHydrateAttempts.set(botId, attempts);
      if (attempts >= 3) {
        this.hydratedPeerBotIds.add(botId);
      } else if (typeof setTimeout === 'function') {
        const existingTimer = this.peerBotHydrateTimers.get(botId);
        if (existingTimer !== undefined) clearTimeout(existingTimer);
        const timerId = setTimeout(() => {
          this.peerBotHydrateTimers.delete(botId);
          if (!this.started || gen !== this.peerBotHydrateGen) return;
          const current = this.state.bots.find((entry) => entry.id === botId);
          if (!current || !isBotLivePeer(current)) return;
          if (!current.avatar || (!current.chatSessionId && !current.homeSessionId)) {
            this.scheduleIncompletePeerBotsHydration([current]);
          }
        }, 2500);
        this.peerBotHydrateTimers.set(botId, timerId);
      }
    } finally {
      if (gen === this.peerBotHydrateGen) {
        this.hydratingPeerBotIds.delete(botId);
      }
    }
  }

  private formatSwitchErrorMessage(errorCode: string, fallbackMessage: string): string {
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    const map = zh ? BOT_SWITCH_ERROR_ZH : BOT_SWITCH_ERROR_EN;
    if (errorCode && map[errorCode]) return map[errorCode];
    for (const [code, text] of Object.entries(map)) {
      if (fallbackMessage.includes(code)) return text;
    }
    if (fallbackMessage) return fallbackMessage;
    return zh ? '切换失败，请稍后重试' : 'Switch failed. Try again.';
  }

  private clearBotSwitchProgress(botId: string): void {
    this.setState((prev) => {
      if (!prev.switchingBotIds[botId]) return prev;
      const next = { ...prev.switchingBotIds };
      delete next[botId];
      return { ...prev, switchingBotIds: next };
    });
  }

  /**
   * Delegate teammate target switching to the unified Cloud V2 switch controller
   * (`__DSH_CLOUD_V2_SWITCH__` / `window.shell.cloudV2`) so ordinary sessions and
   * teammates share one hydration-barrier transaction pipeline (Invariants I1–I5).
   */
  async requestBotTargetSwitch(
    botId: string,
    dstTarget: Partial<ExecutionTargetRef> & { kind: ExecutionTargetKind },
  ): Promise<{ ok: boolean; state: string; opId?: string }> {
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    const bot = this.state.bots.find((item) => item.id === botId);
    if (!bot) return { ok: false, state: 'ABORTED' };

    const sharedController = getSharedCloudV2SwitchController();
    if (sharedController && typeof sharedController.switchEntity === 'function') {
      const res = await sharedController.switchEntity({
        entityId: bot.id,
        entityKind: 'bot',
        srcTarget: resolveBotTargetRef(bot),
        dstTarget,
        displayName: bot.name,
        botAutomationState: botAutomationState(bot),
      });
      if (res.ok) void this.refresh();
      return { ok: Boolean(res.ok), state: res.state ?? (res.ok ? 'COMMITTED' : 'ABORTED'), opId: res.opId };
    }

    const cloudV2 = getCloudV2Bridge();
    if (!cloudV2 || typeof cloudV2.transferStart !== 'function') {
      this.pushToast({
        message: zh ? '当前环境暂不支持切换运行位置。' : 'Switching environments is unavailable here.',
        tone: 'error',
      });
      return { ok: false, state: 'ABORTED' };
    }

    const autoState = botAutomationState(bot);
    if ((autoState.runningWorkers ?? 0) > 0) {
      this.pushToast({
        message: this.formatSwitchErrorMessage('BOT_SWITCH_BLOCKED_ACTIVE_WORKER', ''),
        tone: 'error',
      }, 6000);
      return { ok: false, state: 'ABORTED' };
    }

    const targets = typeof cloudV2.listTargets === 'function'
      ? await Promise.resolve(cloudV2.listTargets()).catch(() => [] as ExecutionTargetRef[])
      : [];
    const srcRef = resolveBotTargetRef(bot);
    const source = switchEndpoint(targets, srcRef);
    const destination = switchEndpoint(targets, dstTarget);
    if (!source || !destination) {
      this.pushToast({
        message: zh ? '请先在账号设置中连接目标云端环境' : 'Connect the destination cloud target in Settings first',
        tone: 'error',
      });
      return { ok: false, state: 'ABORTED' };
    }
    if ((source.kind === 'local') === (destination.kind === 'local')) {
      this.pushToast({
        message: zh ? '请在本机和一个云端环境之间切换' : 'Switch between this device and a cloud environment.',
        tone: 'error',
      });
      return { ok: false, state: 'ABORTED' };
    }

    let res: Record<string, unknown> | null = null;
    try {
      res = await cloudV2.transferStart({
        entityId: bot.id,
        entityKind: 'bot',
        srcTarget: toTransferEndpoint(source),
        dstTarget: toTransferEndpoint(destination),
        botAutomationState: autoState,
      });
    } catch (err) {
      const errMsg = this.formatSwitchErrorMessage('', err instanceof Error ? err.message : String(err ?? ''));
      this.pushToast({ message: errMsg, tone: 'error' }, 6000);
      return { ok: false, state: 'ABORTED' };
    }
    if (res && res.ok === true) {
      const opId = typeof res.opId === 'string' ? res.opId : undefined;
      const entry = res.entry && typeof res.entry === 'object' ? (res.entry as Record<string, unknown>) : null;
      const newSessionId = typeof entry?.targetClientSessionKey === 'string' && entry.targetClientSessionKey
        ? entry.targetClientSessionKey
        : (typeof entry?.targetSessionId === 'string' && entry.targetSessionId
          ? entry.targetSessionId
          : (typeof res.newSessionId === 'string' ? res.newSessionId : null));
      if (newSessionId) {
        await this.publishDestination(bot.id, newSessionId, destination).catch(() => false);
      }
      void this.refresh();
      return { ok: true, state: String(res.state ?? 'COMMITTED'), opId };
    }
    const rawCode = typeof res?.code === 'string' ? res.code : '';
    const rawFallback = typeof res?.error === 'string'
      ? res.error
      : (typeof res?.message === 'string' ? res.message : '');
    const errMsg = this.formatSwitchErrorMessage(rawCode, rawFallback);
    this.pushToast({ message: errMsg, tone: 'error' }, 6000);
    return { ok: false, state: String(res?.state ?? 'ABORTED'), opId: typeof res?.opId === 'string' ? res.opId : undefined };
  }

  // Bot homes are deliberately absent from the normal session catalog.
  // Verify the live destination's own listing, without relying on a stale
  // merged list, before publishing the managed presentation to Harness.
  async publishDestination(botId: string, sessionId: string, target: ExecutionTargetRef): Promise<boolean> {
    const local = target.kind === 'local';
    const targetKey = local ? 'local' : (isRealTargetKey(target.targetKey) ? target.targetKey.trim() : null);
    if (!local && !targetKey) return false;
    const liveBefore = local ? null : (getSharedEnvRegistry()?.get(targetKey!) ?? null);
    if (!local) {
      if (!liveBefore) return false;
      if (target.generationId !== undefined && liveBefore.generationId !== target.generationId) {
        return false;
      }
    }
    const payload = await callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, {
      hostKind: target.kind, targetKey, spaceId: local ? null : target.spaceId,
    });
    if (!local) {
      const liveAfter = getSharedEnvRegistry()?.get(targetKey!) ?? null;
      if (
        !liveAfter
        || liveAfter !== liveBefore
        || (target.generationId !== undefined && liveAfter.generationId !== target.generationId)
      ) {
        return false;
      }
    }
    const matches = payload.bots?.filter((row) => (
      row.id === botId
      && !isRetiredBot(row)
      && resolveKnownBotSession(row) === sessionId
    )) ?? [];
    if (matches.length !== 1 || !this.host.ensureSessionRegistered) return false;
    const bot = { ...matches[0], target: { ...target, targetKey }, activeHostKind: target.kind, spaceId: local ? null : target.spaceId };
    this.host.ensureSessionRegistered(sessionId, buildOpenSessionOptions(bot, botId));
    return true;
  }

  private isRemoteModelsRequest(options: BotRpcOptions): boolean {
    const explicitKey = typeof options.targetKey === 'string' ? options.targetKey.trim() : '';
    if (explicitKey === 'local' || options.hostKind === 'local') return false;
    if (explicitKey || (options.hostKind && options.hostKind !== 'local') || options.spaceId) return true;
    if (options.botId) {
      const binding = getBotTargetBinding(options.botId);
      if (binding && binding !== 'local') return true;
      const bot = this.state.bots.find((b) => b.id === options.botId);
      if (bot && resolveBotTargetRef(bot).kind !== 'local') return true;
    }
    return false;
  }

  async refreshModels(options: BotRpcOptions = {}): Promise<BotModelOption[]> {
    const isRemote = this.isRemoteModelsRequest(options);
    try {
      const res = await callBotRpc<BotModelCatalog | BotModelOption[]>(RPC_METHODS.AGENT_CHOICES, {}, options);
      const list = modelChoices(res);
      if (!isRemote) {
        this.setState({ models: list });
      }
      return list;
    } catch (err) {
      console.warn('[dsh-bots] Failed to load model choices', err);
      return isRemote ? [] : this.state.models;
    }
  }

  async refreshBotChatTree(botId: string, options: BotRpcOptions = {}): Promise<BotChatTree | null> {
    try {
      const rpcOpts: BotRpcOptions = options.botId ? options : { ...options, botId };
      const tree = await callBotRpc<BotChatTree>(RPC_METHODS.CHAT_TREE, { botId }, rpcOpts);
      if (tree && Array.isArray(tree.chats)) {
        const projected = mapChatTreeForHost({ ...tree, botId }, botId) ?? { ...tree, botId };
        this.setState((prev) => ({ ...prev, chatsByBot: { ...prev.chatsByBot, [botId]: projected } }));
        return projected;
      }
      return null;
    } catch (err) {
      console.warn(`[dsh-bots] Failed to load chatTree for ${botId}`, err);
      return null;
    }
  }

  async updateBot(botId: string, patch: Partial<BotRecord>): Promise<BotRecord | null> {
    const prevBot = this.state.bots.find((bot) => bot.id === botId) ?? null;
    const rollbackPatch: Partial<BotRecord> = {};
    if (prevBot) {
      for (const key of Object.keys(patch) as Array<keyof BotRecord>) {
        (rollbackPatch as Record<string, unknown>)[key] = prevBot[key];
      }
    }
    this.editVersion += 1;
    this.setState((prev) => ({
      ...prev,
      bots: prev.bots.map((bot) => (bot.id === botId ? { ...bot, ...patch } : bot)),
    }));
    try {
      const res = await callBotRpc<{ bot?: BotRecord } | BotRecord>(RPC_METHODS.UPDATE, { botId, ...patch });
      const updated = (res && 'bot' in res && res.bot ? res.bot : res) as BotRecord | undefined;
      if (updated?.id) {
        this.setState((prev) => ({ ...prev, bots: prev.bots.map((b) => (b.id === botId ? { ...b, ...updated } : b)) }));
        return updated;
      }
      return null;
    } catch (err) {
      if (prevBot) {
        this.setState((prev) => ({
          ...prev,
          bots: prev.bots.map((b) => (b.id === botId ? { ...b, ...rollbackPatch } : b)),
        }));
      }
      this.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      return null;
    }
  }

  applyBotPatchLocal(botId: string, patch: Partial<BotRecord>): void {
    this.editVersion += 1;
    this.setState((prev) => ({
      ...prev,
      bots: prev.bots.map((b) => (b.id === botId ? { ...b, ...patch } : b)),
    }));
  }

  async setBotMuted(botId: string, muted: boolean): Promise<BotRecord | null> {
    return this.updateBot(botId, { muted });
  }

  async reorderBots(orderedIds: string[]): Promise<void> {
    const prevOrders = new Map(this.state.bots.map((b) => [b.id, b.sidebarOrder]));
    const orderMap = new Map(orderedIds.map((id, idx) => [id, idx]));
    this.editVersion += 1;
    this.setState((prev) => ({
      ...prev,
      bots: sortBotsBySidebarOrder(prev.bots.map((b) => (orderMap.has(b.id) ? { ...b, sidebarOrder: orderMap.get(b.id) } : b))) as BotRecord[],
    }));
    const updatable = orderedIds
      .map((botId, sidebarOrder) => ({ botId, sidebarOrder, bot: this.state.bots.find((b) => b.id === botId) }))
      .filter(({ bot }) => Boolean(bot && !isRetiredBot(bot) && this.isBotTargetActive(bot)));
    try {
      await Promise.all(updatable.map(({ botId, sidebarOrder }) => callBotRpc(RPC_METHODS.UPDATE, { botId, sidebarOrder }, { botId })));
    } catch (err) {
      this.setState((prev) => ({
        ...prev,
        bots: sortBotsBySidebarOrder(
          prev.bots.map((b) => (prevOrders.has(b.id) ? { ...b, sidebarOrder: prevOrders.get(b.id) } : b)),
        ) as BotRecord[],
      }));
      this.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  }

  async createBot(params: Record<string, unknown>): Promise<BotRecord> {
    const seq = ++this.selectionSeq;
    this.editVersion += 1;
    const res = await callBotRpc<{ bot?: BotRecord; sessionId?: string } | BotRecord>(RPC_METHODS.CREATE, params);
    const bot = (res && 'bot' in res && res.bot ? res.bot : res) as BotRecord;
    const rawSessionId = (res && 'sessionId' in res && typeof res.sessionId === 'string'
      ? res.sessionId : bot.chatSessionId ?? bot.homeSessionId) ?? null;
    const sessionId = resolveBotUiSessionId(bot, rawSessionId) ?? rawSessionId;
    this.setSectionCollapsed(false);
    this.setState((prev) => ({
      ...prev,
      bots: sortBotsBySidebarOrder([bot, ...prev.bots.filter((i) => i.id !== bot.id)]) as BotRecord[],
      ...(seq === this.selectionSeq ? { activeBotId: bot.id, activeGroupId: null, activeSessionId: sessionId } : {}),
    }));
    if (sessionId && seq === this.selectionSeq) {
      this.host.openSession?.(sessionId, buildOpenSessionOptions(bot, bot.id, 'dsh-bots:home'));
    }
    void this.refresh();
    return bot;
  }

  async deleteBot(botId: string): Promise<{ deleted: boolean; folderPath?: string }> {
    const prevBot = this.state.bots.find((bot) => bot.id === botId) ?? null;
    const prevActiveBotId = this.state.activeBotId;
    const prevActiveSessionId = this.state.activeSessionId;
    const removedBotSessions = new Set<string>();
    if (prevBot) {
      const known = resolveBotUiSessionId(prevBot, resolveKnownBotSession(prevBot));
      if (known) removedBotSessions.add(known);
      if (prevBot.chatSessionId) removedBotSessions.add(prevBot.chatSessionId);
      if (prevBot.homeSessionId) removedBotSessions.add(prevBot.homeSessionId);
    }
    this.deletingBotIds.add(botId);
    this.editVersion += 1;
    this.setState((prev) => ({
      ...prev,
      bots: prev.bots.filter((bot) => bot.id !== botId),
      activeBotId: prev.activeBotId === botId ? null : prev.activeBotId,
      activeSessionId: prev.activeBotId === botId || (prev.activeSessionId && removedBotSessions.has(prev.activeSessionId))
        ? null
        : prev.activeSessionId,
    }));
    try {
      const result = await callBotRpc<{ deleted?: boolean; folderPath?: string }>(RPC_METHODS.DELETE, { botId });
      this.deletingBotIds.delete(botId);
      this.deletedBotTimestamps.set(botId, Date.now());
      bindBotTargetKey(botId, null);
      this.setState((prev) => {
        const nextChatsByBot = { ...prev.chatsByBot };
        delete nextChatsByBot[botId];
        const nextNeedsYou = { ...prev.needsYou };
        delete nextNeedsYou[botId];
        const nextSwitching = { ...prev.switchingBotIds };
        delete nextSwitching[botId];
        return {
          ...prev,
          chatsByBot: nextChatsByBot,
          needsYou: nextNeedsYou,
          switchingBotIds: nextSwitching,
          activeBotId: prev.activeBotId === botId ? null : prev.activeBotId,
          activeSessionId: prev.activeBotId === botId || (prev.activeSessionId && removedBotSessions.has(prev.activeSessionId))
            ? null
            : prev.activeSessionId,
          settingsRoute: prev.settingsRoute?.botId === botId ? null : prev.settingsRoute,
        };
      });
      return { deleted: result?.deleted !== false, folderPath: result?.folderPath };
    } catch (err) {
      this.deletingBotIds.delete(botId);
      this.setState((prev) => ({
        ...prev,
        bots: prevBot && !prev.bots.some((b) => b.id === botId)
          ? (sortBotsBySidebarOrder([...prev.bots, prevBot]) as BotRecord[])
          : prev.bots,
        activeBotId: prev.activeBotId === null && prevActiveBotId === botId ? botId : prev.activeBotId,
        activeSessionId: prev.activeSessionId === null && prevActiveBotId === botId ? prevActiveSessionId : prev.activeSessionId,
      }));
      throw err;
    }
  }

  async updateGlobalSettings(patch: Partial<BotGlobalSettings>): Promise<void> {
    const prevSnapshot: BotGlobalSettings = {
      botsEnabled: this.state.botsEnabled,
      skipNewHomeChatConfirm: this.state.skipNewHomeChatConfirm,
      hideBotCreatedWorkspaces: this.state.hideBotCreatedWorkspaces,
      botSidebarView: this.state.botSidebarView,
      sidebarBotsHeight: this.state.sidebarBotsHeight,
      sidebarProjectsFirst: this.state.sidebarProjectsFirst,
      petBotId: this.state.petBotId,
    };
    const nextPatch: Partial<BotGlobalSettings> = {
      ...patch,
      ...(patch.botSidebarView ? { botSidebarView: normalizeBotSidebarView(patch.botSidebarView) as BotSidebarView } : {}),
      ...(patch.sidebarBotsHeight !== undefined ? { sidebarBotsHeight: normalizeSidebarBotsHeight(patch.sidebarBotsHeight) } : {}),
    };
    this.editVersion += 1;
    if (nextPatch.sidebarProjectsFirst !== undefined) syncProjectsFirstAttribute(nextPatch.sidebarProjectsFirst);
    this.setState(nextPatch);
    try {
      await callBotRpc(RPC_METHODS.SETTINGS_SET, nextPatch as Record<string, unknown>);
    } catch (err) {
      const rollback: Partial<BotGlobalSettings> = {};
      for (const key of Object.keys(nextPatch) as Array<keyof BotGlobalSettings>) {
        (rollback as Record<string, unknown>)[key] = prevSnapshot[key];
      }
      if (nextPatch.sidebarProjectsFirst !== undefined) {
        syncProjectsFirstAttribute(prevSnapshot.sidebarProjectsFirst);
      }
      this.setState(rollback);
      this.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  }

  private async ensureRemoteTargetReadyForOpen(
    bot: BotRecord,
    isStale: () => boolean = () => false,
  ): Promise<
    | { ok: true; targetKey: string; client: SharedEnvClientLike; wakeConfirmed: boolean }
    | { ok: false }
  > {
    const toastIfCurrent = (message: string) => {
      if (!isStale()) this.pushToast({ message, tone: 'error' });
    };
    const ref = resolveBotTargetRef(bot);
    if (!isRealTargetKey(ref.targetKey)) {
      toastIfCurrent('暂未定位到该队友所在环境，请稍候或刷新');
      return { ok: false };
    }
    const targetKey = ref.targetKey.trim();
    const client = getSharedEnvRegistry()?.get(targetKey);
    if (!client) {
      const known = this.knownCloudTargets.get(targetKey);
      const msg = (known?.authState === AUTH_STATES.AUTH_EXPIRED || known?.authState === AUTH_STATES.SIGNED_OUT)
        ? '云端登录已过期，请重新登录'
        : '队友所在环境暂不可用，请检查连接后重试';
      toastIfCurrent(msg);
      return { ok: false };
    }
    const axes = readClientTargetAxes(client);
    if (axes.authState === AUTH_STATES.AUTH_EXPIRED || axes.authState === AUTH_STATES.SIGNED_OUT) {
      toastIfCurrent('云端登录已过期，请重新登录');
      return { ok: false };
    }
    if (axes.accessGates.canControl === false) {
      toastIfCurrent('队友所在环境暂不可用，请检查连接后重试');
      return { ok: false };
    }
    if (axes.linkState === LINK_STATES.RECONNECTING || axes.linkState === LINK_STATES.OFFLINE) {
      toastIfCurrent('队友所在环境暂不可用，请检查连接后重试');
      return { ok: false };
    }
    if (
      axes.runtimeState === RUNTIME_STATES.SLEEPING
      || axes.runtimeState === RUNTIME_STATES.WARMING
      || axes.authState === AUTH_STATES.RESTORING
    ) {
      const cloudV2 = getCloudV2Bridge();
      if (typeof cloudV2?.ensureReady !== 'function') {
        const msg = axes.runtimeState === RUNTIME_STATES.WARMING
          ? '云端空间启动中，请稍候'
          : '云端空间休眠中，正在等待唤醒';
        toastIfCurrent(msg);
        return { ok: false };
      }
      let pending = this.wakeInFlightByKey.get(targetKey);
      if (!pending) {
        pending = Promise.resolve(cloudV2.ensureReady({
          connectionId: client.targetRef?.connectionId ?? ref.connectionId ?? null,
          spaceId: client.targetRef?.spaceId ?? ref.spaceId ?? null,
          ...(typeof client.generationId === 'number' && client.generationId > 0 ? { generationId: client.generationId } : {}),
          wake: true,
        }))
          .then((res) => Boolean(res?.ok))
          .catch(() => false)
          .finally(() => {
            if (this.wakeInFlightByKey.get(targetKey) === pending) {
              this.wakeInFlightByKey.delete(targetKey);
            }
          });
        this.wakeInFlightByKey.set(targetKey, pending);
      }
      const woke = await pending;
      if (isStale()) return { ok: false };
      if (!woke) {
        toastIfCurrent('云端空间暂未唤醒，请稍后重试');
        return { ok: false };
      }
      const liveAfter = getSharedEnvRegistry()?.get(targetKey);
      if (!liveAfter || liveAfter !== client || liveAfter.generationId !== client.generationId) {
        toastIfCurrent('队友连接已更换，请刷新后重试');
        return { ok: false };
      }
      return { ok: true, targetKey, client: liveAfter, wakeConfirmed: true };
    }
    return { ok: true, targetKey, client, wakeConfirmed: false };
  }

  private chatTreeContainsSession(tree: BotChatTree | BotChatRow[] | undefined, sessionId: string): boolean {
    if (!tree) return false;
    const rows = Array.isArray(tree) ? tree : (Array.isArray(tree.chats) ? tree.chats : []);
    for (const chat of rows) {
      if (chat?.sessionId === sessionId || chat?.chatId === sessionId) return true;
      const recent = (chat as { recent?: Array<{ sessionId?: string }> }).recent;
      for (const list of [chat?.running, chat?.finished, recent]) {
        if (!Array.isArray(list)) continue;
        for (const worker of list) {
          if (worker?.sessionId === sessionId) return true;
        }
      }
    }
    const wsChats = !Array.isArray(tree) ? tree.workspaceChats : undefined;
    if (Array.isArray(wsChats)) {
      for (const entry of wsChats) {
        if (entry?.sessionId === sessionId) return true;
      }
    } else if (wsChats && typeof wsChats === 'object') {
      for (const val of Object.values(wsChats)) {
        if (val === sessionId) return true;
      }
    }
    return false;
  }

  async openBotHome(botId: string): Promise<void> {
    const bot = this.state.bots.find((entry) => entry.id === botId);
    if (!bot || isRetiredBot(bot)) return;
    const seq = ++this.selectionSeq;
    const ref = resolveBotTargetRef(bot);
    const known = resolveBotUiSessionId(bot, resolveKnownBotSession(bot));

    if (ref.kind === 'local') {
      const openOpts = buildOpenSessionOptions(bot, botId, 'dsh-bots:home');
      this.setState((prev) => ({
        ...prev,
        activeBotId: botId,
        activeGroupId: null,
        activeSessionId: known,
        offlineActiveBotBanner: prev.offlineActiveBotBanner?.botId === botId ? prev.offlineActiveBotBanner : null,
      }));
      if (known) { this.host.openSession?.(known, openOpts); void this.markChatSeen(botId, known, true); }
      if ((bot?.upNextCount ?? 0) > 0) void this.markUpNextSeen(botId);
      try {
        const res = await callBotRpc<{ sessionId?: string }>(RPC_METHODS.CHAT_OPEN, { botId }, { botId, hostKind: 'local', targetKey: 'local' });
        if (seq !== this.selectionSeq || this.state.activeBotId !== botId) return;
        const latestBot = this.state.bots.find((entry) => entry.id === botId) ?? bot;
        const sid = resolveBotUiSessionId(latestBot, res?.sessionId) ?? known;
        if (!sid) { this.setState({ activeBotId: null }); return; }
        this.setState((prev) => applyOpenedBotSession(prev, botId, sid, known));
        if (sid !== known) {
          this.host.openSession?.(sid, buildOpenSessionOptions(latestBot, botId, 'dsh-bots:home'));
          void this.markChatSeen(botId, sid, true);
        }
      } catch (err) {
        if (seq !== this.selectionSeq) return;
        if (!known && this.state.activeBotId === botId) this.setState({ activeBotId: null });
        this.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      }
      return;
    }

    // Remote / cloud bot: verify ownership (and transparently wake sleeping official cloud)
    // BEFORE pushing any session into local Harness.
    const ready = await this.ensureRemoteTargetReadyForOpen(bot, () => seq !== this.selectionSeq);
    if (seq !== this.selectionSeq || !ready.ok) return;

    const rpcOpts: BotRpcOptions = {
      botId,
      hostKind: bot.activeHostKind ?? ref.kind,
      targetKey: ready.targetKey,
      spaceId: ref.spaceId ?? null,
      wakeConfirmed: ready.wakeConfirmed,
    };
    try {
      let verifiedBot: BotRecord = bot;
      if (ready.wakeConfirmed) {
        const listRes = await callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, {
          hostKind: bot.activeHostKind ?? ref.kind,
          targetKey: ready.targetKey,
          spaceId: ref.spaceId ?? null,
          wakeConfirmed: true,
        });
        if (seq !== this.selectionSeq) return;
        if (getSharedEnvRegistry()?.get(ready.targetKey) !== ready.client) {
          this.pushToast({ message: '队友连接已更换，请刷新后重试', tone: 'error' });
          return;
        }
        const liveRow = (listRes.bots ?? []).find((row) => row.id === botId);
        if (!liveRow || isRetiredBot(liveRow)) {
          this.pushToast({ message: '未找到该队友或已迁移，请刷新后重试', tone: 'error' });
          return;
        }
        verifiedBot = {
          ...bot,
          ...liveRow,
          target: { ...ref, targetKey: ready.targetKey },
          disconnected: false,
          dotState: liveRow.dotState === 'disconnected' ? 'idle' : liveRow.dotState,
        };
      }
      const res = await callBotRpc<{ sessionId?: string }>(RPC_METHODS.CHAT_OPEN, { botId }, rpcOpts);
      if (seq !== this.selectionSeq) return;
      if (getSharedEnvRegistry()?.get(ready.targetKey) !== ready.client) {
        this.pushToast({ message: '队友连接已更换，请刷新后重试', tone: 'error' });
        return;
      }
      const latestBot = this.state.bots.find((entry) => entry.id === botId) ?? verifiedBot;
      const verifiedKnown = resolveBotUiSessionId(verifiedBot, resolveKnownBotSession(verifiedBot));
      const sid = resolveBotUiSessionId(latestBot, res?.sessionId) ?? verifiedKnown;
      if (!sid) {
        this.setState((prev) => (prev.activeBotId === botId ? { ...prev, activeBotId: null } : prev));
        return;
      }
      this.setState((prev) => applyOpenedBotSession(prev, botId, sid, known));
      this.host.openSession?.(sid, buildOpenSessionOptions(verifiedBot, botId, 'dsh-bots:home'));
      void this.markChatSeen(botId, sid, true, rpcOpts);
      if (isBotLivePeer(verifiedBot) && !this.state.chatsByBot[botId]) void this.refreshBotChatTree(botId, rpcOpts);
      if ((verifiedBot.upNextCount ?? 0) > 0) void this.markUpNextSeen(botId, rpcOpts);
      if (ready.wakeConfirmed) void this.refresh();
    } catch (err) {
      if (seq !== this.selectionSeq) return;
      this.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  }

  prepareSessionDrag(
    bot: BotRecord,
    rawSessionId?: string | null,
    owner = 'dsh-bots:home',
    displayTitle?: string,
  ): string | null {
    const uiSid = resolveBotUiSessionId(bot, rawSessionId ?? resolveKnownBotSession(bot));
    if (!uiSid) return null;
    const openOpts = buildOpenSessionOptions(bot, bot.id, owner);
    const trimmedTitle = typeof displayTitle === 'string' ? displayTitle.trim() : '';
    if (trimmedTitle) {
      openOpts.botName = trimmedTitle;
    }
    this.host.ensureSessionRegistered?.(uiSid, openOpts);
    return uiSid;
  }

  async openBotChat(botId: string, sessionId: string): Promise<void> {
    const bot = this.state.bots.find((entry) => entry.id === botId);
    if (!bot || isRetiredBot(bot)) return;
    const seq = ++this.selectionSeq;
    const ref = resolveBotTargetRef(bot);
    const uiSid = resolveBotUiSessionId(bot, sessionId) ?? sessionId;
    const isHome = uiSid === resolveBotUiSessionId(bot, bot.homeSessionId ?? bot.chatSessionId);

    if (ref.kind === 'local') {
      this.setState((prev) => ({
        ...prev,
        activeBotId: botId,
        activeGroupId: null,
        activeSessionId: uiSid,
        offlineActiveBotBanner: prev.offlineActiveBotBanner?.botId === botId ? prev.offlineActiveBotBanner : null,
      }));
      this.host.openSession?.(uiSid, buildOpenSessionOptions(bot, botId, isHome ? 'dsh-bots:home' : 'dsh-bots:chat'));
      void this.markChatSeen(botId, uiSid, true);
      return;
    }

    const binding = getBotTargetBinding(botId);
    const expectedTargetKey = binding && typeof binding === 'object'
      ? binding.targetKey
      : (isRealTargetKey(ref.targetKey) ? ref.targetKey.trim() : null);
    if (!expectedTargetKey) {
      this.pushToast({ message: '暂未定位到该队友所在环境，请稍候或刷新', tone: 'error' });
      return;
    }
    const preWakeOwner = getSharedEnvRegistry()?.resolveSessionTarget?.(uiSid) ?? null;
    if (preWakeOwner && preWakeOwner !== expectedTargetKey) {
      this.pushToast({ message: '队友与当前环境不匹配，请刷新后重试', tone: 'error' });
      return;
    }
    if (preWakeOwner !== expectedTargetKey) {
      this.pushToast({ message: '暂未定位到该会话所在环境，请刷新后重试', tone: 'error' });
      return;
    }

    const ready = await this.ensureRemoteTargetReadyForOpen(bot, () => seq !== this.selectionSeq);
    if (seq !== this.selectionSeq || !ready.ok) return;
    if (ready.targetKey !== expectedTargetKey) {
      this.pushToast({ message: '队友与当前环境不匹配，请刷新后重试', tone: 'error' });
      return;
    }
    const rpcOpts: BotRpcOptions = {
      botId,
      hostKind: bot.activeHostKind ?? ref.kind,
      targetKey: ready.targetKey,
      spaceId: ref.spaceId ?? null,
      wakeConfirmed: ready.wakeConfirmed,
    };
    let verifiedBot: BotRecord = bot;
    if (ready.wakeConfirmed) {
      try {
        const listRes = await callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, {
          hostKind: bot.activeHostKind ?? ref.kind,
          targetKey: ready.targetKey,
          spaceId: ref.spaceId ?? null,
          wakeConfirmed: true,
        });
        if (seq !== this.selectionSeq) return;
        if (getSharedEnvRegistry()?.get(ready.targetKey) !== ready.client) {
          this.pushToast({ message: '队友连接已更换，请刷新后重试', tone: 'error' });
          return;
        }
        const liveRow = (listRes.bots ?? []).find((row) => row.id === botId);
        if (!liveRow || isRetiredBot(liveRow)) {
          this.pushToast({ message: '未找到该队友或已迁移，请刷新后重试', tone: 'error' });
          return;
        }
        verifiedBot = {
          ...bot,
          ...liveRow,
          target: { ...ref, targetKey: ready.targetKey },
          disconnected: false,
          dotState: liveRow.dotState === 'disconnected' ? 'idle' : liveRow.dotState,
        };
        const liveTree = mapChatTreeForHost(listRes.chatsByBot?.[botId], botId);
        let liveHasSession = liveRow.chatSessionId === uiSid
          || liveRow.homeSessionId === uiSid
          || liveRow.activeRawSessionId === uiSid
          || this.chatTreeContainsSession(liveTree, uiSid);
        let checkedTree = Boolean(liveTree);
        if (!liveHasSession) {
          const fetchedTree = await callBotRpc<BotChatTree>(RPC_METHODS.CHAT_TREE, { botId }, rpcOpts).catch(() => null);
          if (seq !== this.selectionSeq) return;
          if (getSharedEnvRegistry()?.get(ready.targetKey) !== ready.client) {
            this.pushToast({ message: '队友连接已更换，请刷新后重试', tone: 'error' });
            return;
          }
          if (fetchedTree && Array.isArray(fetchedTree.chats)) {
            checkedTree = true;
            liveHasSession = this.chatTreeContainsSession(fetchedTree, uiSid);
          }
        }
        const ownerAfter = getSharedEnvRegistry()?.resolveSessionTarget?.(uiSid) ?? null;
        if (ownerAfter !== ready.targetKey) {
          this.pushToast({ message: '暂未定位到该会话所在环境，请刷新后重试', tone: 'error' });
          return;
        }
        if (checkedTree && !liveHasSession) {
          this.pushToast({ message: '未找到该会话或已迁移，请刷新后重试', tone: 'error' });
          return;
        }
      } catch (err) {
        if (seq !== this.selectionSeq) return;
        this.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
        return;
      }
    }
    if (getSharedEnvRegistry()?.get(ready.targetKey) !== ready.client) {
      this.pushToast({ message: '队友连接已更换，请刷新后重试', tone: 'error' });
      return;
    }
    this.setState((prev) => ({
      ...prev,
      activeBotId: botId,
      activeGroupId: null,
      activeSessionId: uiSid,
      offlineActiveBotBanner: prev.offlineActiveBotBanner?.botId === botId ? prev.offlineActiveBotBanner : null,
    }));
    this.host.openSession?.(uiSid, buildOpenSessionOptions(verifiedBot, botId, isHome ? 'dsh-bots:home' : 'dsh-bots:chat'));
    if (isBotLivePeer(verifiedBot) && !this.state.chatsByBot[botId]) void this.refreshBotChatTree(botId, rpcOpts);
    void this.markChatSeen(botId, uiSid, true, rpcOpts);
    if (ready.wakeConfirmed) void this.refresh();
  }

  openGroup(groupId: string, threadId?: string): void {
    this.selectionSeq += 1;
    this.setState({ activeGroupId: groupId, activeBotId: null, activeSessionId: null, offlineActiveBotBanner: null });
    this.host.selectPanel?.('dsh-bots:group', { groupId, ...(threadId ? { threadId } : {}) });
  }

  async resetBotHomeChat(botId: string, options: { skipConfirm?: boolean; dontAskAgain?: boolean } = {}): Promise<void> {
    if (!options.skipConfirm && !this.state.skipNewHomeChatConfirm) {
      this.openModal({ kind: 'confirm-new-home', botId });
      return;
    }
    const seq = ++this.selectionSeq;
    if (options.dontAskAgain) await this.updateGlobalSettings({ skipNewHomeChatConfirm: true });
    const res = await callBotRpc<{ sessionId?: string }>(RPC_METHODS.CHAT_RESET, { botId });
    const bot = this.state.bots.find((entry) => entry.id === botId);
    const uiSid = resolveBotUiSessionId(bot, res?.sessionId);
    if (uiSid && seq === this.selectionSeq) {
      this.setState({ activeBotId: botId, activeGroupId: null, activeSessionId: uiSid });
      this.host.openSession?.(uiSid, buildOpenSessionOptions(bot, botId, 'dsh-bots:home'));
    }
    void this.refresh();
  }

  async startSideChat(botId: string, options: { title?: string; prompt?: string } = {}): Promise<string | null> {
    const seq = ++this.selectionSeq;
    const res = await callBotRpc<{ sessionId?: string }>(RPC_METHODS.SESSION_START, { botId, ...options });
    const bot = this.state.bots.find((entry) => entry.id === botId);
    const sessionId = resolveBotUiSessionId(bot, res?.sessionId);
    if (sessionId) {
      if (seq === this.selectionSeq) {
        this.setState({ activeBotId: botId, activeGroupId: null, activeSessionId: sessionId });
        this.host.openSession?.(sessionId, buildOpenSessionOptions(bot, botId, 'dsh-bots:chat'));
      }
      void this.refreshBotChatTree(botId);
    }
    return sessionId;
  }

  async markChatSeen(botId: string, sessionId: string | null, seen: boolean, options: BotRpcOptions = {}): Promise<void> {
    this.setState((prev) => {
      const nextTree = seen ? markTreeChatSeen(prev.chatsByBot[botId], sessionId) : undefined;
      const bots = prev.bots.map((b) => (b.id !== botId ? b : {
        ...b,
        unread: !seen,
        ...(seen
          ? {
            dotState: clearSeenDotState(b.dotState),
            ...(b.chatDotState !== undefined ? { chatDotState: clearSeenDotState(b.chatDotState) } : {}),
          }
          : {}),
      }));
      return { ...prev, bots, ...(nextTree ? { chatsByBot: { ...prev.chatsByBot, [botId]: nextTree } } : {}) };
    });
    try {
      const rpcOpts: BotRpcOptions = options.botId ? options : { ...options, botId };
      await callBotRpc(seen ? RPC_METHODS.CHATS_SEEN : RPC_METHODS.CHATS_UNSEEN, { botId, ...(sessionId ? { sessionId } : {}) }, rpcOpts);
    } catch (err) { console.warn(`[dsh-bots] Failed to update read status for ${botId}`, err); }
  }

  async markUpNextSeen(botId: string, options: BotRpcOptions = {}): Promise<void> {
    this.setState((prev) => ({ ...prev, bots: prev.bots.map((b) => (b.id === botId ? { ...b, upNextCount: 0 } : b)) }));
    try {
      const rpcOpts: BotRpcOptions = options.botId ? options : { ...options, botId };
      await callBotRpc(RPC_METHODS.UP_NEXT_SEEN, { botId }, rpcOpts);
    } catch (err) {
      console.warn(`[dsh-bots] Failed to mark up-next seen for ${botId}`, err);
    }
  }

  resolveGroupRpcOptions(
    groupId?: string | null,
    botIds?: readonly string[],
  ): BotRpcOptions {
    const cleanGroupId = groupId?.trim();
    const existing = cleanGroupId
      ? this.state.groups.find((g) => g.id === cleanGroupId) ?? null
      : null;

    const effectiveBotIds = botIds?.length
      ? botIds
      : (existing?.members?.map((m) => m.botId).filter(Boolean) ?? []);

    const memberTargets = new Map<string, { kind: ExecutionTargetKind; targetKey: string | null; spaceId: string | null }>();
    for (const rawId of effectiveBotIds) {
      const id = rawId.trim();
      if (!id) continue;
      const bot = this.state.bots.find((b) => b.id === id);
      const binding = getBotTargetBinding(id);
      if (binding === 'unresolved') {
        throw new BotRpcError('TARGET_UNRESOLVED', '暂未定位到该队友所在环境，请稍候或刷新', 'groups');
      }
      if (bot) {
        const ref = resolveBotTargetRef(bot);
        if (ref.kind === 'local') {
          memberTargets.set('local', { kind: 'local', targetKey: 'local', spaceId: null });
        } else {
          if (!isRealTargetKey(ref.targetKey)) {
            throw new BotRpcError('TARGET_UNRESOLVED', '暂未定位到该队友所在环境，请稍候或刷新', 'groups');
          }
          memberTargets.set(ref.targetKey.trim(), { kind: ref.kind, targetKey: ref.targetKey.trim(), spaceId: ref.spaceId ?? null });
        }
      } else if (binding === 'local') {
        memberTargets.set('local', { kind: 'local', targetKey: 'local', spaceId: null });
      } else if (binding && typeof binding === 'object') {
        memberTargets.set(binding.targetKey, { kind: 'primary-cloud', targetKey: binding.targetKey, spaceId: null });
      }
    }

    if (memberTargets.size > 1) {
      throw new BotRpcError('TARGET_MISMATCH', '群聊成员必须位于同一环境，不支持混选本机与云端队友', 'groups');
    }

    const singleMemberTarget = memberTargets.size === 1 ? [...memberTargets.values()][0] : null;
    if (existing) {
      const existingKey = isRealTargetKey(existing.targetKey)
        ? existing.targetKey.trim()
        : (isRealTargetKey(existing.target?.targetKey) ? existing.target.targetKey.trim() : null);
      if (existing.activeHostKind && existing.activeHostKind !== 'local') {
        if (!existingKey) {
          if (singleMemberTarget && singleMemberTarget.kind !== 'local' && singleMemberTarget.targetKey) {
            return {
              hostKind: existing.activeHostKind,
              targetKey: singleMemberTarget.targetKey,
              spaceId: existing.spaceId ?? singleMemberTarget.spaceId,
            };
          }
          throw new BotRpcError('TARGET_UNRESOLVED', '暂未定位到该群聊所在环境，请稍候或刷新', 'groups');
        }
        if (singleMemberTarget && singleMemberTarget.targetKey !== existingKey) {
          throw new BotRpcError('TARGET_MISMATCH', '群聊成员与当前环境不匹配，请刷新后重试', 'groups');
        }
        return {
          hostKind: existing.activeHostKind,
          targetKey: existingKey,
          spaceId: existing.spaceId ?? null,
        };
      }
      if (singleMemberTarget && singleMemberTarget.kind !== 'local') {
        throw new BotRpcError('TARGET_MISMATCH', '群聊成员与当前环境不匹配，请刷新后重试', 'groups');
      }
      return { hostKind: 'local', targetKey: 'local', spaceId: null };
    }

    if (singleMemberTarget) {
      return {
        hostKind: singleMemberTarget.kind,
        targetKey: singleMemberTarget.targetKey,
        spaceId: singleMemberTarget.spaceId,
      };
    }
    return { hostKind: 'local', targetKey: 'local', spaceId: null };
  }

  async createGroup(params: { name: string; botIds: string[]; replyMode?: BotGroupReplyMode }): Promise<BotGroupRecord> {
    const rpcOpts = this.resolveGroupRpcOptions(null, params.botIds);
    const res = await callBotRpc<{ group?: BotGroupRecord } | BotGroupRecord>(RPC_METHODS.GROUPS_CREATE, params, rpcOpts);
    const rawGroup = (res && 'group' in res && res.group ? res.group : res) as BotGroupRecord;
    const group: BotGroupRecord = rpcOpts.hostKind
      ? {
        ...rawGroup,
        activeHostKind: rawGroup.activeHostKind ?? rpcOpts.hostKind,
        targetKey: rawGroup.targetKey ?? rpcOpts.targetKey ?? null,
        spaceId: rawGroup.spaceId ?? rpcOpts.spaceId ?? null,
      }
      : rawGroup;
    this.setState((prev) => ({ ...prev, groups: [group, ...prev.groups.filter((i) => i.id !== group.id)] }));
    this.openGroup(group.id);
    return group;
  }

  async updateGroup(
    groupId: string,
    params: { name?: string; botIds?: string[]; replyMode?: BotGroupReplyMode; unread?: boolean },
  ): Promise<BotGroupRecord | null> {
    const rpcOpts = this.resolveGroupRpcOptions(groupId, params.botIds);
    const res = await callBotRpc<{ group?: BotGroupRecord } | BotGroupRecord>(RPC_METHODS.GROUPS_UPDATE, { groupId, ...params }, rpcOpts);
    const updated = (res && 'group' in res && res.group ? res.group : res) as BotGroupRecord | undefined;
    if (updated?.id) {
      this.setState((prev) => ({ ...prev, groups: prev.groups.map((i) => (i.id === groupId ? { ...i, ...updated } : i)) }));
      return updated;
    }
    return null;
  }

  async renameGroup(
    groupId: string,
    params: { name?: string; threadId?: string; threadTitle?: string },
  ): Promise<BotGroupRecord | null> {
    const rpcOpts = this.resolveGroupRpcOptions(groupId);
    const res = await renameBotGroup({ groupId, ...params }, rpcOpts);
    const updated = res?.group;
    if (updated?.id) {
      this.setState((prev) => ({
        ...prev,
        groups: prev.groups.map((item) => (item.id === groupId ? { ...item, ...updated } : item)),
      }));
      return updated;
    }
    if (params.name !== undefined) {
      this.setState((prev) => ({
        ...prev,
        groups: prev.groups.map((item) => (item.id === groupId ? { ...item, name: params.name! } : item)),
      }));
    }
    return null;
  }

  async sweepQuietChats(openTabSessionIds: string[], options: BotRpcOptions = {}): Promise<void> {
    await sweepQuietBotChats(openTabSessionIds, options);
  }

  async deleteGroup(groupId: string): Promise<void> {
    const prevGroup = this.state.groups.find((g) => g.id === groupId) ?? null;
    const prevActiveGroupId = this.state.activeGroupId;
    const rpcOpts = this.resolveGroupRpcOptions(groupId);
    this.setState((prev) => ({
      ...prev,
      groups: prev.groups.filter((i) => i.id !== groupId),
      activeGroupId: prev.activeGroupId === groupId ? null : prev.activeGroupId,
    }));
    try {
      await callBotRpc(RPC_METHODS.GROUPS_DELETE, { groupId }, rpcOpts);
    } catch (err) {
      this.setState((prev) => ({
        ...prev,
        groups: prevGroup && !prev.groups.some((g) => g.id === groupId)
          ? [...prev.groups, prevGroup]
          : prev.groups,
        activeGroupId: prev.activeGroupId === null && prevActiveGroupId === groupId ? groupId : prev.activeGroupId,
      }));
      throw err;
    }
  }

  setSectionCollapsed(collapsed: boolean): void {
    writeStorageJson(STORAGE_KEYS.sectionCollapsed, collapsed);
    this.setState({ sectionCollapsed: collapsed });
  }

  toggleBotCollapsed(botId: string): void {
    const set = new Set(this.state.collapsedBotIds);
    if (set.has(botId)) set.delete(botId); else set.add(botId);
    const next = [...set];
    writeStorageJson(STORAGE_KEYS.collapsedBots, next);
    this.setState({ collapsedBotIds: next });
  }

  setAllBotsCollapsed(collapsed: boolean): void {
    const next = collapsed ? this.state.bots.map((bot) => bot.id) : [];
    writeStorageJson(STORAGE_KEYS.collapsedBots, next);
    this.setState({ collapsedBotIds: next });
  }

  setChatFold(key: string, fold: 'open' | 'folded'): void {
    const next = withBotChatFold(this.state.chatFolds, key, fold) as Record<string, 'open' | 'folded'>;
    writeStorageJson(STORAGE_KEYS.chatFolds, next);
    this.setState({ chatFolds: next });
  }

  setActiveSelection(sel: { botId?: string | null; groupId?: string | null; sessionId?: string | null }): void {
    this.setState((prev) => {
      const nextBotId = sel.botId !== undefined ? sel.botId : prev.activeBotId;
      const nextGroupId = sel.groupId !== undefined ? sel.groupId : prev.activeGroupId;
      const nextSessionId = sel.sessionId !== undefined ? sel.sessionId : prev.activeSessionId;
      let nextBanner = prev.offlineActiveBotBanner;
      if (nextBanner) {
        const navigatedAway = Boolean(
          nextGroupId
          || (nextBotId && nextBotId !== nextBanner.botId)
          || (nextSessionId && nextBanner.sessionId && nextSessionId !== nextBanner.sessionId),
        );
        if (navigatedAway) {
          nextBanner = null;
        }
      }
      if (
        nextBotId === prev.activeBotId
        && nextGroupId === prev.activeGroupId
        && nextSessionId === prev.activeSessionId
        && nextBanner === prev.offlineActiveBotBanner
      ) {
        return prev;
      }
      return {
        ...prev,
        activeBotId: nextBotId,
        activeGroupId: nextGroupId,
        activeSessionId: nextSessionId,
        offlineActiveBotBanner: nextBanner,
      };
    });
  }

  openTaskDeck(
    botId?: string,
    options: { open?: boolean; view?: 'tasks' | 'overview'; tab?: BotRightPanelTab } = {},
  ): void {
    const targetBotId = botId ?? this.state.activeBotId ?? undefined;
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('dsh:toggle-bot-task-deck', {
        detail: {
          open: options.open ?? true,
          ...(targetBotId ? { botId: targetBotId } : {}),
          ...(options.view ? { view: options.view } : {}),
          ...(options.tab ? { tab: options.tab } : {}),
        },
      }));
    }
  }

  setRightPanelTab(tab: BotRightPanelTab, botId?: string): void {
    this.setState((prev) => ({
      ...prev,
      rightPanelTab: tab,
      rightPanelItemId: null,
      settingsRoute: prev.settingsRoute?.host === 'panel' ? null : prev.settingsRoute,
    }));
    const targetBotId = botId ?? this.state.activeBotId;
    if (targetBotId) {
      this.openTaskDeck(targetBotId, { open: true, tab });
    }
  }

  setRightPanelItemId(itemId: string | null): void { this.setState({ rightPanelItemId: itemId }); }

  openGroupWorkbench(itemId?: string | null): void {
    const activeGroupId = this.state.activeGroupId;
    if (itemId !== undefined) {
      this.setState({ rightPanelItemId: itemId });
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('dsh:open-bot-group-workbench', {
        detail: {
          groupId: activeGroupId,
          itemId: itemId ?? null,
        },
      }));
    }
    if (activeGroupId) {
      this.setState({ activeGroupId });
    }
  }

  openBotSettings(botId: string, options: { host?: 'panel' | 'page'; page?: string | null } = {}): void {
    const host: 'page' = 'page';
    this.setState({ activeBotId: botId, settingsRoute: { host, botId, page: options.page ?? null } });
    this.host.selectPanel?.('dsh-bots:settings', { botId, page: options.page ?? null });
  }

  closeBotSettings(): void { this.setState({ settingsRoute: null }); }
  openModal(modal: BotsModalState): void { this.setState({ modal }); }
  closeModal(): void { this.setState({ modal: null }); }

  openHandToBot(
    workspace: HandToBotWorkspace,
    options: { initialBotId?: string | null; initialPrompt?: string } = {},
  ): void {
    const cwd = String(workspace?.cwd ?? '').trim();
    if (!cwd && !workspace?.sessionId) return;
    if (!this.state.loaded && !this.state.loading) {
      void this.refresh();
    }
    this.openModal({
      kind: 'hand-to-bot',
      workspace: { ...workspace, cwd },
      initialBotId: options.initialBotId ?? null,
      initialPrompt: options.initialPrompt ?? '',
    });
  }

  pushToast(toast: Omit<BotToast, 'id'>, durationMs = 5000): string {
    this.toastSeq += 1;
    const id = `bot-toast-${this.toastSeq}`;
    let evictedIds: string[] = [];
    this.setState((prev) => {
      const kept = prev.toasts.slice(-3);
      if (prev.toasts.length > 3) {
        evictedIds = prev.toasts.slice(0, prev.toasts.length - 3).map((item) => item.id);
      }
      return { ...prev, toasts: [...kept, { id, ...toast }] };
    });
    if (typeof window !== 'undefined') {
      for (const evictedId of evictedIds) {
        const oldTimer = this.toastTimers.get(evictedId);
        if (oldTimer !== undefined) {
          window.clearTimeout(oldTimer);
          this.toastTimers.delete(evictedId);
        }
      }
      if (durationMs > 0) {
        const timerId = window.setTimeout(() => {
          this.toastTimers.delete(id);
          this.dismissToast(id);
        }, durationMs);
        this.toastTimers.set(id, timerId);
      }
    }
    return id;
  }

  dismissToast(id: string): void {
    const timerId = this.toastTimers.get(id);
    if (timerId !== undefined) {
      if (typeof window !== 'undefined') {
        window.clearTimeout(timerId);
      }
      this.toastTimers.delete(id);
    }
    this.setState((prev) => ({ ...prev, toasts: prev.toasts.filter((item) => item.id !== id) }));
  }

  async refreshVoiceState(): Promise<PetVoiceState> {
    const voiceState = await getPetVoiceState();
    this.setState({ voiceState });
    return voiceState;
  }

  async toggleVoice(enabled: boolean): Promise<PetVoiceState> {
    const voiceState = await togglePetVoice(enabled);
    this.setState({ voiceState });
    return voiceState;
  }

  async listCrew(botId: string): Promise<BotCrewAdoption[]> {
    try {
      return await listBotCrew(botId, 'active');
    } catch (err) {
      console.warn(`[dsh-bots] Failed to list crew adoptions for ${botId}`, err);
      return [];
    }
  }

  async adoptCrew(params: {
    botId: string;
    sessionId: string;
    workspaceId?: string;
    cwd?: string;
    title?: string;
    role?: string;
    shareRules?: boolean;
  }): Promise<BotCrewAdoption | null> {
    const adopted = await adoptBotCrew(params);
    void this.refreshBotChatTree(params.botId);
    return adopted;
  }

  async releaseCrew(sessionId: string, botId?: string, membershipEpoch?: number): Promise<void> {
    await releaseBotCrew(sessionId, botId, membershipEpoch);
    if (botId) void this.refreshBotChatTree(botId);
  }

  async approveGroupPlan(groupId: string, messageId: string, threadId?: string): Promise<void> {
    const rpcOpts = this.resolveGroupRpcOptions(groupId);
    await approveGroupPlan(groupId, messageId, threadId, rpcOpts);
    void this.refresh();
  }

  async submitCreateOffer(params: { name?: string; purpose: string; fromBotId?: string }): Promise<unknown> {
    const res = await callBotRpc(RPC_METHODS.CREATE_OFFER, params);
    void this.refresh();
    return res;
  }

  async copyToClipboard(text: string): Promise<boolean> {
    try {
      if (this.host.copyText) { await this.host.copyText(text); return true; }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
      return false;
    } catch (err) {
      console.warn('[dsh-bots] Copy to clipboard failed', err);
      return false;
    }
  }
}

export const botsStore = new BotsStore();

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  const isArrayA = Array.isArray(a);
  if (isArrayA !== Array.isArray(b)) return false;
  if (isArrayA) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i += 1) {
      if (!Object.is(arrA[i], arrB[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(objB, key) || !Object.is(objA[key], objB[key])) return false;
  }
  return true;
}

export function useBotsState<T>(
  selector: (state: BotsState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{
    hasValue: boolean;
    state: BotsState | undefined;
    selector: ((state: BotsState) => T) | undefined;
    isEqual: ((a: T, b: T) => boolean) | undefined;
    value: T | undefined;
  }>({
    hasValue: false,
    state: undefined,
    selector: undefined,
    isEqual: undefined,
    value: undefined,
  });

  const getSnapshot = useCallback((): T => {
    const state = botsStore.getState();
    const cache = cacheRef.current;
    if (
      cache.hasValue
      && cache.state === state
      && cache.selector === selector
      && cache.isEqual === isEqual
    ) {
      return cache.value as T;
    }
    const nextValue = selector(state);
    if (cache.hasValue && isEqual(cache.value as T, nextValue)) {
      cache.state = state;
      cache.selector = selector;
      cache.isEqual = isEqual;
      return cache.value as T;
    }
    cache.hasValue = true;
    cache.state = state;
    cache.selector = selector;
    cache.isEqual = isEqual;
    cache.value = nextValue;
    return nextValue;
  }, [selector, isEqual]);

  return useSyncExternalStore(botsStore.subscribe, getSnapshot, getSnapshot);
}

export function useBotById(botId: string | null | undefined): BotRecord | null {
  return useBotsState((state) => (botId ? state.bots.find((bot) => bot.id === botId) ?? null : null));
}

export function useBotBySessionId(sessionId: string | null | undefined): BotRecord | null {
  return useBotsState((state) => (sessionId ? state.sessionToBotIndex.get(sessionId) ?? null : null));
}

export function useGroupById(groupId: string | null | undefined): BotGroupRecord | null {
  return useBotsState((state) => (groupId ? state.groups.find((group) => group.id === groupId) ?? null : null));
}

function detectBrowserLocale(): string {
  const hostLocale = botsStore.getHost().getLocale?.();
  if (hostLocale) return hostLocale;
  if (typeof document !== 'undefined' && document.documentElement.lang) return document.documentElement.lang;
  if (typeof navigator !== 'undefined' && navigator.language) return navigator.language;
  return 'zh-CN';
}

export type BotsTranslator = (
  key: string,
  fallbackOrParams?: string | Record<string, unknown>,
  maybeParams?: Record<string, unknown>,
) => string;

export function useBotsLocale(): { locale: 'zh-CN' | 'en-US'; tr: BotsTranslator } {
  const [rawLocale, setRawLocale] = useState<string>(detectBrowserLocale);
  useEffect(() => botsStore.getHost().subscribeLocale?.((next) => setRawLocale(next)), []);
  const locale = normalizeLocale(rawLocale) as 'zh-CN' | 'en-US';
  const tr = useMemo(() => createTranslator(locale) as BotsTranslator, [locale]);
  return { locale, tr };
}

export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function formatRelativeTime(ts: number | null | undefined, now: number, locale: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return locale === 'zh-CN' ? '刚刚' : 'now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  return `${Math.floor(days / 30)}mo`;
}
