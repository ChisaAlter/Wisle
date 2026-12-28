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
  RPC_METHODS,
  adoptBotCrew,
  approveGroupPlan,
  bindBotTargetKey,
  registeredBotTargets,
  callBotRpc,
  getBotTargetKey,
  getPetVoiceState,
  listBotCrew,
  releaseBotCrew,
  renameBotGroup,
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
  type ExecutionTargetKind,
  type ExecutionTargetRef,
  modelChoices,
  type BotRecord,
  type BotSidebarView,
  type PetVoiceState,
} from './rpc';
import { normalizeTargetKind, resolveBotTargetRef, type CloudDeviceSummary } from '../components/bot-host-display';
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

function hostStateRank(rawBot: BotRecord, normalizedHostState: BotHostState | null | undefined): number {
  const isRetired = normalizedHostState === 'retired'
    || rawBot.retired === true
    || rawBot.placement?.retired === true;
  if (isRetired) return 0;
  if (normalizedHostState === 'frozen' || Boolean(rawBot.placement?.frozenOperationId)) return 1;
  return 2;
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
      const dedupeKey = `${meta.spaceId ?? ''}\u0000${meta.hostScope}\u0000${group.id}`;
      if (!groupByKey.has(dedupeKey)) {
        groupByKey.set(dedupeKey, {
          ...group,
          activeHostKind: meta.hostKind,
          spaceId: meta.spaceId,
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
      const originDeviceId = typeof rawBot.originDeviceId === 'string' && rawBot.originDeviceId.trim()
        ? rawBot.originDeviceId.trim()
        : undefined;
      const originHostName = typeof rawBot.originHostName === 'string' && rawBot.originHostName.trim()
        ? rawBot.originHostName.trim()
        : undefined;
      const originPlatform = typeof rawBot.originPlatform === 'string' && rawBot.originPlatform.trim()
        ? rawBot.originPlatform.trim()
        : undefined;
      const rawEpoch = rawBot.placementEpoch ?? rawBot.placement?.leaseEpoch ?? rawBot.placement?.placementEpoch;
      const epoch = typeof rawEpoch === 'number' && Number.isFinite(rawEpoch) ? rawEpoch : 0;
      const rawRevision = rawBot.snapshotRevision ?? rawBot.placement?.snapshotRevision;
      const revision = typeof rawRevision === 'number' && Number.isFinite(rawRevision) ? rawRevision : 0;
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
      const targetRef = snap.target ? {
        ...snap.target, kind: isPeerBot ? 'peer-device' as const : snap.target.kind,
      } : resolveBotTargetRef({
        ...rawBot,
        activeHostKind: effectiveHostKind,
        spaceId: effectiveSpaceId,
      });

      const projectedBot: BotRecord = {
        ...rawBot,
        target: targetRef,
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
      let shouldReplace = !prev;
      if (prev) {
        if (epoch !== prev.epoch) {
          shouldReplace = epoch > prev.epoch;
        } else if (stateRank !== prev.stateRank) {
          shouldReplace = stateRank > prev.stateRank;
        } else if (revision !== prev.revision) {
          shouldReplace = revision > prev.revision;
        } else if (updatedAt !== prev.updatedAt) {
          shouldReplace = updatedAt > prev.updatedAt;
        }
      }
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
  private sseStreamsByKey = new Map<string, { streamKey: string; dispose: () => void }>();
  private unsubCloudState: (() => void) | null = null;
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
  private readonly knownCloudTargets = new Map<string, { displayName?: string; connectionState?: string | null }>();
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

  private buildSseHostTargets(): Array<{ id: string; streamKey: string; target: BotEventsHostTarget }> {
    const entries: Array<{ id: string; streamKey: string; target: BotEventsHostTarget }> = [
      { id: 'local', streamKey: 'local', target: { hostKind: 'local', targetKey: 'local', spaceId: null } },
    ];
    for (const remote of registeredBotTargets()) {
      entries.push({
        id: remote.targetKey,
        streamKey: JSON.stringify([remote.targetKey, remote.generationId, remote.spaceId]),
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
      if (!next || next.streamKey !== active.streamKey) {
        active.dispose();
        this.sseStreamsByKey.delete(id);
      }
    }

    for (const entry of desired) {
      if (this.sseStreamsByKey.has(entry.id)) continue;
      const dispose = subscribeBotEvents({
        onChanged: (scope) => this.handleSseChange(scope),
        onReconnect: () => { void this.refresh(); },
        onError: (err) => { console.warn('[dsh-bots] SSE connection error; will retry', err); },
      }, { hosts: [entry.target] });
      this.sseStreamsByKey.set(entry.id, { streamKey: entry.streamKey, dispose });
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
    if (hasTargetsList || hasConnectionsList) {
      const savedTargetKeys = new Set<string>();
      const savedConnectionIds = new Set<string>();
      const nextKnown = new Map<string, { displayName?: string; connectionState?: string | null }>();
      if (hasTargetsList) {
        for (const item of snapshot.targets as Array<Record<string, unknown>>) {
          if (!item || typeof item !== 'object' || item.kind === 'local') continue;
          const tk = typeof item.targetKey === 'string' && item.targetKey ? item.targetKey : null;
          if (!tk) continue;
          savedTargetKeys.add(tk);
          if (typeof item.connectionId === 'string' && item.connectionId) savedConnectionIds.add(item.connectionId);
          nextKnown.set(tk, {
            displayName: typeof item.displayName === 'string' && item.displayName ? item.displayName : undefined,
            connectionState: typeof item.connectionState === 'string'
              ? item.connectionState
              : (typeof item.state === 'string' ? item.state : null),
          });
        }
      }
      if (hasConnectionsList) {
        for (const item of snapshot.connections as Array<Record<string, unknown>>) {
          if (!item || typeof item !== 'object' || item.kind === 'local') continue;
          if (typeof item.connectionId === 'string' && item.connectionId) savedConnectionIds.add(item.connectionId);
          const tk = typeof item.targetKey === 'string' && item.targetKey ? item.targetKey : null;
          if (tk) {
            savedTargetKeys.add(tk);
            if (!nextKnown.has(tk)) {
              nextKnown.set(tk, {
                displayName: typeof item.displayName === 'string' && item.displayName ? item.displayName : undefined,
                connectionState: typeof item.connectionState === 'string' ? item.connectionState : null,
              });
            }
          }
        }
      }
      this.knownCloudTargets.clear();
      for (const [tk, meta] of nextKnown.entries()) this.knownCloudTargets.set(tk, meta);
      for (const [cachedKey, cachedSnap] of [...this.lastRemoteSnapshots.entries()]) {
        const stillSaved = hasTargetsList
          ? savedTargetKeys.has(cachedKey)
          : (savedTargetKeys.has(cachedKey)
            || Boolean(cachedSnap.target?.connectionId && savedConnectionIds.has(cachedSnap.target.connectionId)));
        if (!stillSaved) {
          this.lastRemoteSnapshots.delete(cachedKey);
        }
      }
    } else if (snapshot.signedIn === false) {
      for (const [cachedKey, cachedSnap] of [...this.lastRemoteSnapshots.entries()]) {
        if (cachedSnap.hostKind === 'primary-cloud' || cachedSnap.target?.kind === 'primary-cloud') {
          this.lastRemoteSnapshots.delete(cachedKey);
          this.knownCloudTargets.delete(cachedKey);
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
    this.setState((prev) => ({
      ...prev,
      switchingBotIds: nextSwitching,
      ...(nextDevices !== undefined ? { cloudDevices: nextDevices } : {}),
    }));
    if (this.started) {
      // The cloud renderer consumes the same IPC event and updates the
      // registry. Wait for all subscribers before inspecting its generation.
      queueMicrotask(() => {
        if (!this.started) return;
        const previous = this.sseStreamsByKey;
        const desired = this.buildSseHostTargets();
        const changed = desired.some(row => previous.get(row.id)?.streamKey !== row.streamKey)
          || previous.size !== desired.length;
        if (changed) this.syncSseStreams();
        const trigger = typeof snapshot.trigger === 'string' ? snapshot.trigger : '';
        if (changed || /^(?:account:|auth:|transfer:(?:COMPLETED|FORKED|RETURNED|ROLLED_BACK))/.test(trigger)) {
          void this.refresh();
        }
      });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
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
    this.unsubCloudState?.();
    this.unsubCloudState = null;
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

    const updatedBot: BotRecord = {
      ...prevBot,
      activeHostKind: nextHostKind,
      spaceId: nextSpaceId,
      target: resolveBotTargetRef({ ...prevBot, activeHostKind: nextHostKind, spaceId: nextSpaceId }),
      hostState: resolvedHostState ?? 'active',
      pendingDraftCount: draftCount,
      pendingConflictCount: conflictCount,
      pendingReconcileOutboundCount: outboundCount,
      lastConfirmedCheckpointAtMs: checkpointAt,
      ...(summary.activeRawSessionId ? { activeRawSessionId: summary.activeRawSessionId } : {}),
    };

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
      if (scope.needsYou) {
        const counts = scope.needsYou.counts ?? {};
        const prevKeys = Object.keys(prev.needsYou);
        const nextKeys = Object.keys(counts);
        if (prevKeys.length !== nextKeys.length || nextKeys.some((id) => prev.needsYou[id] !== counts[id])) {
          needsYouChanged = true;
        }
        let botsChanged = false;
        const mapped = prev.bots.map((bot) => {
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
          ? { needsYou: scope.needsYou.counts, needsYouAt: scope.needsYou.at, needsYouStaleInMs: scope.needsYou.staleInMs ?? null }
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
    const startVersion = this.editVersion;
    const gen = ++this.refreshGen;
    this.setState({ loading: true, error: null });
    try {
      const remoteTargets = registeredBotTargets();
      const activeRemoteKeys = new Set(remoteTargets.map((remote) => remote.targetKey));
      const localPromise = callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, { hostKind: 'local', targetKey: 'local' });
      const remotePromises = remoteTargets.map((remote) => (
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
          };
        } else {
          nextRemoteHealth[remote.targetKey] = {
            targetKey: remote.targetKey,
            kind: remote.kind,
            displayName: remote.displayName ?? prevHealth?.displayName ?? remote.targetKey,
            spaceId: remote.spaceId ?? null,
            offline: true,
            lastSyncedAt: prevHealth?.lastSyncedAt ?? null,
            error: error ?? 'Remote target unavailable',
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
      // Preserve cached remote snapshots read-only across full transient disconnects
      // (when a saved target is Reconnecting/Degraded/Disconnected or temporarily unregistered);
      // snapshots are evicted only on explicit logout or target removal in applyCloudV2State().
      for (const [cachedKey, cachedSnap] of this.lastRemoteSnapshots.entries()) {
        if (activeRemoteKeys.has(cachedKey)) continue;
        const prevHealth = this.state.remoteTargetHealth[cachedKey];
        const knownMeta = this.knownCloudTargets.get(cachedKey);
        nextRemoteHealth[cachedKey] = {
          targetKey: cachedKey,
          kind: cachedSnap.hostKind,
          displayName: knownMeta?.displayName ?? cachedSnap.target?.displayName ?? prevHealth?.displayName ?? cachedKey,
          spaceId: cachedSnap.spaceId ?? null,
          offline: true,
          lastSyncedAt: prevHealth?.lastSyncedAt ?? null,
          error: knownMeta?.connectionState || prevHealth?.error || 'Remote target disconnected',
        };
        const fallbackBots = cachedSnap.payload.bots ?? [];
        if (fallbackBots.length > 0) {
          const offlineBots: BotRecord[] = fallbackBots.map((bot) => ({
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
              bots: offlineBots,
            },
          });
        }
      }
      const merged = snapshots.length > 1
        ? mergeHostBotLists(snapshots, { selfMachineId: this.state.selfMachineId })
        : localPayload;
      this.setState({ remoteTargetHealth: nextRemoteHealth });
      this.applyListPayload(merged);
    } catch (err) {
      if (gen !== this.refreshGen) return;
      this.setState({ loading: false, loaded: true, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private applyListPayload(payload: BotListPayload): void {
    const resolveEpoch = (bot?: BotRecord | null): number | undefined => {
      const raw = bot?.placementEpoch ?? bot?.placement?.leaseEpoch ?? bot?.placement?.placementEpoch;
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
      const floored = Math.floor(raw);
      return floored >= 1 ? floored : undefined;
    };
    const prevById = new Map(this.state.bots.map((b) => [b.id, b]));
    const deduped = new Map<string, BotRecord>();
    for (const bot of payload.bots ?? []) {
      if (!bot?.id || this.deletingBotIds.has(bot.id)) continue;
      const botEpoch = resolveEpoch(bot);
      const normalizedBot: BotRecord = botEpoch !== undefined && bot.placementEpoch !== botEpoch
        ? { ...bot, placementEpoch: botEpoch }
        : bot;
      const existing = deduped.get(bot.id);
      if (!existing || (botEpoch ?? 0) >= (resolveEpoch(existing) ?? 0)) {
        const prev = prevById.get(bot.id);
        const sameEpoch = Boolean(prev && (resolveEpoch(prev) ?? 0) === (botEpoch ?? 0));
        const isPeer = isBotLivePeer(normalizedBot);
        const pickKnown = <K extends keyof BotRecord>(key: K, treatNullAsMissing = false): BotRecord[K] => {
          const nextVal = normalizedBot[key];
          if (!isPeer || !prev) return nextVal;
          if (nextVal === undefined) return prev[key];
          if (treatNullAsMissing && (nextVal === null || nextVal === '')) return prev[key];
          return nextVal;
        };
        const mergedBot: BotRecord = sameEpoch && prev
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
        deduped.set(bot.id, mergedBot);
      }
    }
    const sortedBots = sortBotsBySidebarOrder([...deduped.values()]) as BotRecord[];
    for (const bot of sortedBots) {
      const targetRef = resolveBotTargetRef(bot);
      bindBotTargetKey(bot.id, targetRef.kind === 'local' ? null : (targetRef.targetKey ?? null));
    }
    const needs = extractNeedsYou(payload);
    this.scheduleInboxRefresh(needs.staleInMs);
    const sidebarProjectsFirst = payload.sidebarProjectsFirst ?? this.state.sidebarProjectsFirst;
    syncProjectsFirstAttribute(sidebarProjectsFirst);
    const incomingChatsMap = payload.chatsByBot ? normalizeChatsMap(payload.chatsByBot) : this.state.chatsByBot;
    const chatsMap: Record<string, BotChatTree> = { ...incomingChatsMap };
    for (const bot of sortedBots) {
      if (isBotLivePeer(bot) && !chatsMap[bot.id] && this.state.chatsByBot[bot.id]) {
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
        const restoredBot = deduped.get(nextBanner.botId);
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
      } else if (prev.activeBotId && !deduped.has(prev.activeBotId) && !this.deletingBotIds.has(prev.activeBotId)) {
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
      const activeBotRecord = (nextActiveBotId ? deduped.get(nextActiveBotId) : undefined)
        ?? (nextActiveSessionId ? buildBotSessionIndex(sortedBots, chatsMap).get(nextActiveSessionId) : undefined);
      if (activeBotRecord && isBotLivePeer(activeBotRecord)) {
        const activeSid = nextActiveSessionId
          ?? resolveBotUiSessionId(activeBotRecord, resolveKnownBotSession(activeBotRecord));
        queueResync(activeSid, activeBotRecord);
      }

      return {
        ...prev,
        loaded: true, loading: false, error: null,
        bots: sortedBots,
        groups: Array.isArray(payload.groups) ? payload.groups : prev.groups,
        chatsByBot: chatsMap,
        models: payload.models ? modelChoices(payload.models) : prev.models,
        needsYou: needs.counts, needsYouAt: needs.at, needsYouStaleInMs: needs.staleInMs,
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

  private scheduleIncompletePeerBotsHydration(bots: readonly BotRecord[]): void {
    for (const bot of bots) {
      if (!isBotLivePeer(bot) || !bot.id) continue;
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
      const res = await callBotRpc<{ bot?: BotRecord } | BotRecord>('bots.get', { botId });
      if (!this.started || gen !== this.peerBotHydrateGen) return;
      const raw = (res && typeof res === 'object' && 'bot' in res && res.bot ? res.bot : res) as BotRecord | null;
      if (!raw || typeof raw !== 'object') return;
      this.hydratedPeerBotIds.add(botId);
      this.peerBotHydrateAttempts.delete(botId);
      const effectiveSpaceId = bot.spaceId ?? this.state.accountHubSpaceId ?? null;
      const {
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
        activeHostKind: bot.activeHostKind ?? 'device-shared',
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
      const newSessionId = typeof res.newSessionId === 'string' ? res.newSessionId : null;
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
    const payload = await callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, {
      hostKind: target.kind, targetKey: local ? 'local' : target.targetKey, spaceId: local ? null : target.spaceId,
    });
    const matches = payload.bots?.filter(row => row.id === botId && !row.retired && !row.placement?.retired
      && resolveKnownBotSession(row) === sessionId) ?? [];
    if (matches.length !== 1 || !this.host.ensureSessionRegistered) return false;
    const bot = { ...matches[0], target, activeHostKind: target.kind, spaceId: local ? null : target.spaceId };
    this.host.ensureSessionRegistered(sessionId, buildOpenSessionOptions(bot, botId));
    return true;
  }

  async refreshModels(): Promise<BotModelOption[]> {
    try {
      const res = await callBotRpc<BotModelCatalog | BotModelOption[]>(RPC_METHODS.AGENT_CHOICES);
      const list = modelChoices(res);
      this.setState({ models: list });
      return list;
    } catch (err) {
      console.warn('[dsh-bots] Failed to load model choices', err);
      return this.state.models;
    }
  }

  async refreshBotChatTree(botId: string): Promise<BotChatTree | null> {
    try {
      const tree = await callBotRpc<BotChatTree>(RPC_METHODS.CHAT_TREE, { botId });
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
    try {
      await Promise.all(orderedIds.map((botId, sidebarOrder) => callBotRpc(RPC_METHODS.UPDATE, { botId, sidebarOrder })));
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

  async openBotHome(botId: string): Promise<void> {
    const seq = ++this.selectionSeq;
    const bot = this.state.bots.find((entry) => entry.id === botId);
    const known = resolveBotUiSessionId(bot, resolveKnownBotSession(bot));
    const openOpts = buildOpenSessionOptions(bot, botId, 'dsh-bots:home');
    this.setState((prev) => ({
      ...prev,
      activeBotId: botId,
      activeGroupId: null,
      activeSessionId: known,
      offlineActiveBotBanner: prev.offlineActiveBotBanner?.botId === botId ? prev.offlineActiveBotBanner : null,
    }));
    if (known) { this.host.openSession?.(known, openOpts); void this.markChatSeen(botId, known, true); }
    if (isBotLivePeer(bot) && !this.state.chatsByBot[botId]) void this.refreshBotChatTree(botId);
    if ((bot?.upNextCount ?? 0) > 0) void this.markUpNextSeen(botId);
    try {
      const res = await callBotRpc<{ sessionId?: string }>(RPC_METHODS.CHAT_OPEN, { botId });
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
      if (!known && seq === this.selectionSeq && this.state.activeBotId === botId) this.setState({ activeBotId: null });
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

  openBotChat(botId: string, sessionId: string): void {
    this.selectionSeq += 1;
    const bot = this.state.bots.find((entry) => entry.id === botId);
    const uiSid = resolveBotUiSessionId(bot, sessionId) ?? sessionId;
    const isHome = uiSid === resolveBotUiSessionId(bot, bot?.homeSessionId ?? bot?.chatSessionId);
    this.setState((prev) => ({
      ...prev,
      activeBotId: botId,
      activeGroupId: null,
      activeSessionId: uiSid,
      offlineActiveBotBanner: prev.offlineActiveBotBanner?.botId === botId ? prev.offlineActiveBotBanner : null,
    }));
    this.host.openSession?.(uiSid, buildOpenSessionOptions(bot, botId, isHome ? 'dsh-bots:home' : 'dsh-bots:chat'));
    if (isBotLivePeer(bot) && !this.state.chatsByBot[botId]) void this.refreshBotChatTree(botId);
    void this.markChatSeen(botId, uiSid, true);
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

  async markChatSeen(botId: string, sessionId: string | null, seen: boolean): Promise<void> {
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
      await callBotRpc(seen ? RPC_METHODS.CHATS_SEEN : RPC_METHODS.CHATS_UNSEEN, { botId, ...(sessionId ? { sessionId } : {}) });
    } catch (err) { console.warn(`[dsh-bots] Failed to update read status for ${botId}`, err); }
  }

  async markUpNextSeen(botId: string): Promise<void> {
    this.setState((prev) => ({ ...prev, bots: prev.bots.map((b) => (b.id === botId ? { ...b, upNextCount: 0 } : b)) }));
    try { await callBotRpc(RPC_METHODS.UP_NEXT_SEEN, { botId }); } catch (err) {
      console.warn(`[dsh-bots] Failed to mark up-next seen for ${botId}`, err);
    }
  }

  private resolveGroupRpcOptions(
    groupId?: string | null,
    botIds?: readonly string[],
  ): { hostKind?: BotHostKind; targetKey?: string | null; spaceId?: string | null } {
    const cleanGroupId = typeof groupId === 'string' ? groupId.trim() : '';
    const existing = cleanGroupId
      ? this.state.groups.find((g) => g.id === cleanGroupId) ?? null
      : null;
    if (existing?.activeHostKind && existing.activeHostKind !== 'local') {
      return {
        hostKind: existing.activeHostKind,
        spaceId: existing.spaceId ?? null,
      };
    }
    if (Array.isArray(botIds)) {
      for (const id of botIds) {
        const targetKey = getBotTargetKey(id);
        if (targetKey && targetKey !== 'local') {
          const bot = this.state.bots.find((b) => b.id === id);
          return {
            hostKind: bot ? normalizeTargetKind(bot) : 'primary-cloud',
            targetKey,
            spaceId: bot?.spaceId ?? null,
          };
        }
      }
    }
    return {};
  }

  async createGroup(params: { name: string; botIds: string[]; replyMode?: BotGroupReplyMode }): Promise<BotGroupRecord> {
    const rpcOpts = this.resolveGroupRpcOptions(null, params.botIds);
    const res = await callBotRpc<{ group?: BotGroupRecord } | BotGroupRecord>(RPC_METHODS.GROUPS_CREATE, params, rpcOpts);
    const rawGroup = (res && 'group' in res && res.group ? res.group : res) as BotGroupRecord;
    const group: BotGroupRecord = rpcOpts.hostKind
      ? { ...rawGroup, activeHostKind: rawGroup.activeHostKind ?? rpcOpts.hostKind, spaceId: rawGroup.spaceId ?? rpcOpts.spaceId ?? null }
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

  async sweepQuietChats(openTabSessionIds: string[]): Promise<void> {
    await sweepQuietBotChats(openTabSessionIds);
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
    await approveGroupPlan(groupId, messageId, threadId);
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
