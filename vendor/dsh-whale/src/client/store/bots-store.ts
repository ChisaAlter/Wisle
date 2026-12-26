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
  callBotRpc,
  getBotCloudProxyConfig,
  getBotHostPlacement,
  getPetVoiceState,
  listBotCrew,
  onBotEpochDrift,
  onOutboundPendingReconcile,
  onStaleLeaseEpoch,
  releaseBotCrew,
  renameBotGroup,
  setBotCloudProxyConfig,
  setBotHostPlacement,
  setBotHostPlacements,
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
  type BotHostPlacement,
  type BotHostState,
  type BotListPayload,
  type BotModelCatalog,
  type BotModelOption,
  modelChoices,
  type BotRecord,
  type BotSidebarView,
  type OutboundPendingReconcileInfo,
  type PetVoiceState,
  type StaleLeaseEpochInfo,
} from './rpc';
import {
  evaluateCloudDeviceAccess,
  getMountedCloudSpaces,
  isLivePeerSelfEcho,
  isPeerEntityId,
  parsePeerEntityId,
  resolveVerifiedAccountHubSpaceIdFromState,
} from './peer-routing';
import type { CloudDeviceSummary } from '../components/bot-host-display';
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

function encodeCloudSessionId(spaceId: string | null | undefined, sessionId: string | null | undefined): string | null {
  const cleanSid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanSid) return null;
  if (!spaceId || cleanSid.startsWith('cloud:')) return cleanSid;
  return `cloud:${spaceId}:${cleanSid}`;
}

function resolveBotUiSessionId(bot: BotRecord | undefined, sessionId: string | null | undefined): string | null {
  const cleanSid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanSid) return null;
  if (bot && bot.activeHostKind && bot.activeHostKind !== 'local' && bot.spaceId) {
    return encodeCloudSessionId(bot.spaceId, cleanSid);
  }
  return cleanSid;
}

function buildOpenSessionOptions(bot: BotRecord | undefined, botId: string, owner = 'dsh-bots:home') {
  return {
    botId,
    ...(bot?.name ? { botName: bot.name } : {}),
    owner,
    ...(bot?.activeHostKind ? { hostKind: bot.activeHostKind } : {}),
    ...(bot?.spaceId ? { spaceId: bot.spaceId } : {}),
    ...(bot?.homePath ? { cwd: bot.homePath } : {}),
    ...(bot?.shareSource ? { shareSource: bot.shareSource } : {}),
    ...(bot?.originMachineId ? { originMachineId: bot.originMachineId } : {}),
    ...(bot?.originDeviceId ? { originDeviceId: bot.originDeviceId } : {}),
    ...(bot?.originHostName ? { originHostName: bot.originHostName } : {}),
    ...(bot?.originPlatform ? { originPlatform: bot.originPlatform } : {}),
  };
}

function stripCloudSessionPrefix(sessionId: string | null | undefined): string {
  const clean = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!clean.startsWith('cloud:')) return clean;
  const first = clean.indexOf(':');
  const second = clean.indexOf(':', first + 1);
  return second > first ? clean.slice(second + 1) : clean;
}

function mapChatTreeForHost(tree: BotChatTree | BotChatRow[] | undefined, botId: string, hostKind: BotHostKind, spaceId?: string | null): BotChatTree | undefined {
  if (!tree) return undefined;
  const normalized: BotChatTree = Array.isArray(tree) ? { botId, chats: tree } : { ...tree, botId };
  if (hostKind === 'local' || !spaceId) return normalized;
  return {
    ...normalized,
    chats: normalized.chats.map((row) => ({
      ...row,
      sessionId: encodeCloudSessionId(spaceId, row.sessionId) ?? row.sessionId,
      running: row.running?.map((w) => (w.sessionId ? { ...w, sessionId: encodeCloudSessionId(spaceId, w.sessionId) ?? w.sessionId } : w)),
      finished: row.finished?.map((w) => (w.sessionId ? { ...w, sessionId: encodeCloudSessionId(spaceId, w.sessionId) ?? w.sessionId } : w)),
    })),
  };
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
  const parsedPeer = parsePeerEntityId(group.id);
  const isPeer = group.activeHostKind === 'device-shared'
    || group.shareSource === 'live-peer'
    || Boolean(parsedPeer);
  const hostKind: BotHostKind = isPeer
    ? 'device-shared'
    : (group.activeHostKind ?? snap.hostKind);
  const spaceId = hostKind === 'local' ? null : (group.spaceId ?? snap.spaceId ?? null);
  const originMachineId = typeof group.originMachineId === 'string' && group.originMachineId.trim()
    ? group.originMachineId.trim()
    : (isPeer ? (parsedPeer?.machineId ?? null) : null);
  const hostScope = hostKind === 'local'
    ? 'local'
    : (hostKind === 'device-shared' ? `device-shared:${originMachineId ?? 'peer'}` : hostKind);
  return { hostKind, spaceId, originMachineId, hostScope };
}

function isBotLivePeer(bot: Pick<BotRecord, 'id' | 'activeHostKind' | 'shareSource'> | null | undefined): boolean {
  if (!bot) return false;
  return bot.activeHostKind === 'device-shared'
    || bot.shareSource === 'live-peer'
    || isPeerEntityId(bot.id);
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
      if (snap.hostKind !== 'local' && isLivePeerSelfEcho(group, selfMachineId)) {
        continue;
      }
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
      // Strict self-echo suppression: ONLY `shareSource === 'live-peer' && originMachineId === selfMachineId`.
      // Never suppresses promoted `cloud-sandbox` bots carrying a bare `originMachineId`.
      if (snap.hostKind !== 'local' && isLivePeerSelfEcho(rawBot, selfMachineId)) {
        continue;
      }
      const recordedPlacement = getBotHostPlacement(rawBot.id);
      const parsedPeer = parsePeerEntityId(rawBot.id);
      const isPeerBot = rawBot.activeHostKind === 'device-shared'
        || rawBot.shareSource === 'live-peer'
        || Boolean(parsedPeer);
      const effectiveHostKind: BotHostKind = isPeerBot
        ? 'device-shared'
        : (rawBot.activeHostKind ?? snap.hostKind);
      const effectiveSpaceId = effectiveHostKind === 'local' ? null : (rawBot.spaceId ?? spaceId);
      const originMachineId = typeof rawBot.originMachineId === 'string' && rawBot.originMachineId.trim()
        ? rawBot.originMachineId.trim()
        : (isPeerBot ? (parsedPeer?.machineId ?? undefined) : undefined);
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
      const epoch = typeof rawEpoch === 'number' && Number.isFinite(rawEpoch)
        ? rawEpoch
        : (recordedPlacement && recordedPlacement.hostKind === effectiveHostKind ? recordedPlacement.placementEpoch : 0);
      const rawRevision = rawBot.snapshotRevision ?? rawBot.placement?.snapshotRevision;
      const revision = typeof rawRevision === 'number' && Number.isFinite(rawRevision)
        ? rawRevision
        : 0;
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

      const projectedBot: BotRecord = {
        ...rawBot,
        activeHostKind: effectiveHostKind,
        spaceId: effectiveSpaceId,
        placementEpoch: epoch,
        ...(isPeerBot && !rawBot.shareSource ? { shareSource: 'live-peer' } : {}),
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
        ...(effectiveHostKind !== 'local' && effectiveSpaceId
          ? {
            chatSessionId: encodeCloudSessionId(effectiveSpaceId, rawBot.chatSessionId ?? rawBot.activeRawSessionId),
            homeSessionId: encodeCloudSessionId(effectiveSpaceId, rawBot.homeSessionId ?? rawBot.activeRawSessionId),
          }
          : {}),
      };
      const projectedTree = mapChatTreeForHost(chatsMap[rawBot.id], rawBot.id, effectiveHostKind, effectiveSpaceId);
      const botNeeds = snapNeeds.counts[rawBot.id];

      const prev = winnerById.get(rawBot.id);
      const matchesRecorded = Boolean(
        recordedPlacement
        && recordedPlacement.hostKind === effectiveHostKind
        && (recordedPlacement.spaceId ?? null) === effectiveSpaceId,
      );
      const prevMatchesRecorded = Boolean(
        prev && recordedPlacement
        && recordedPlacement.hostKind === prev.hostKind
        && (recordedPlacement.spaceId ?? null) === prev.spaceId,
      );

      let shouldReplace = !prev;
      if (prev) {
        if (epoch !== prev.epoch) {
          shouldReplace = epoch > prev.epoch;
        } else if (stateRank !== prev.stateRank) {
          shouldReplace = stateRank > prev.stateRank;
        } else if (matchesRecorded !== prevMatchesRecorded) {
          shouldReplace = matchesRecorded;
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

interface DesktopCloudBridgeLike {
  getState?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  onStateChanged?: (listener: (next: Record<string, unknown>) => void) => (() => void) | void;
  listDevices?: (opts?: { spaceId?: string }) => Promise<Record<string, unknown> | unknown[]> | Record<string, unknown> | unknown[];
  startCloudSwitch?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  getCloudSwitch?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  listPendingCloudSwitches?: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cloudShareGet?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  cloudShareStatus?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  cloudShareSetExclusion?: (payload: {
    kind: 'bot' | 'workspace' | 'session';
    botId?: string;
    workspaceId?: string;
    sessionId?: string;
    excluded: boolean;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function normalizeStringList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function extractCloudDevicesList(rawState: unknown): CloudDeviceSummary[] | null {
  if (!rawState || typeof rawState !== 'object') return null;
  const candidates = Array.isArray(rawState)
    ? [rawState]
    : [
      (rawState as Record<string, unknown>).devices,
      (rawState as Record<string, unknown>).serverDevices,
      (rawState as Record<string, unknown>).items,
    ];
  let foundArray = false;
  const out: CloudDeviceSummary[] = [];
  const seen = new Set<string>();
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    foundArray = true;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const dev = item as CloudDeviceSummary;
      const key = firstNonEmptyString(dev.machineId, dev.deviceId, dev.id);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(dev);
    }
  }
  return foundArray ? out : null;
}

function isSpaceExplicitlyTeam(
  rawState: Record<string, unknown> | null | undefined,
  spaceId: string | null,
): boolean {
  if (!spaceId || !Array.isArray(rawState?.spaces)) return false;
  const matched = rawState.spaces.find((sp) => (
    sp && typeof sp === 'object'
    && String((sp as Record<string, unknown>).id ?? (sp as Record<string, unknown>).spaceId ?? '').trim() === spaceId
  )) as Record<string, unknown> | undefined;
  if (!matched) return false;
  const kind = String(matched.kind ?? matched.type ?? '').trim().toLowerCase();
  return kind === 'team';
}

function getDesktopCloudBridge(): DesktopCloudBridgeLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    shell?: { cloud?: DesktopCloudBridgeLike };
    dshDesktop?: { shell?: { cloud?: DesktopCloudBridgeLike } };
  };
  return win.shell?.cloud ?? win.dshDesktop?.shell?.cloud ?? null;
}

export function isBotHostSwitchAvailable(): boolean {
  return typeof getDesktopCloudBridge()?.startCloudSwitch === 'function';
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
      { id: 'local', streamKey: 'local', target: { hostKind: 'local', spaceId: null } },
    ];
    const cfg = getBotCloudProxyConfig();
    for (const spaceId of getMountedCloudSpaces(cfg)) {
      entries.push({
        id: `cloud:${spaceId}`,
        streamKey: `cloud:${spaceId}|${cfg.proxyBaseUrl ?? ''}|${cfg.accountKey ?? ''}`,
        target: { hostKind: 'cloud-sandbox', spaceId },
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
        onEpochDrift: () => { void this.refresh(); },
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

  private applyCloudSharePayload(raw: Record<string, unknown> | null | undefined): void {
    if (!raw || typeof raw !== 'object') return;
    const shareObj = (raw.cloudShare && typeof raw.cloudShare === 'object'
      ? raw.cloudShare
      : (raw.cloudShareState && typeof raw.cloudShareState === 'object'
        ? raw.cloudShareState
        : raw)) as Record<string, unknown>;
    const exclusionsObj = (shareObj.exclusions && typeof shareObj.exclusions === 'object'
      ? shareObj.exclusions
      : shareObj) as Record<string, unknown>;
    const nextEnabled = typeof shareObj.enabled === 'boolean'
      ? (shareObj.enabled && shareObj.corrupt !== true)
      : this.state.cloudShareEnabled;
    const nextMachineId = firstNonEmptyString(shareObj.machineId, this.state.selfMachineId);
    const parsedExcluded = normalizeStringList(exclusionsObj.excludedBotIds);
    const nextExcluded = parsedExcluded ?? this.state.cloudShareExcludedBotIds;
    this.setState((prev) => {
      const sameExcluded = prev.cloudShareExcludedBotIds.length === nextExcluded.length
        && prev.cloudShareExcludedBotIds.every((id, idx) => id === nextExcluded[idx]);
      if (
        prev.cloudShareEnabled === nextEnabled
        && prev.selfMachineId === nextMachineId
        && sameExcluded
      ) {
        return prev;
      }
      return {
        ...prev,
        cloudShareEnabled: nextEnabled,
        selfMachineId: nextMachineId,
        cloudShareExcludedBotIds: nextExcluded,
      };
    });
  }

  private evictOfflinePeerMachines(machineIds: readonly string[]): void {
    const offlineSet = new Set(machineIds.map((id) => String(id || '').trim()).filter(Boolean));
    if (offlineSet.size === 0) return;

    const toEvict = this.state.bots.filter((bot) => {
      if (!isBotLivePeer(bot)) return false;
      const mId = bot.originMachineId ?? parsePeerEntityId(bot.id)?.machineId ?? '';
      return Boolean(mId && offlineSet.has(mId));
    });
    if (toEvict.length === 0) return;

    const evictedIds = new Set(toEvict.map((b) => b.id));
    for (const botId of evictedIds) {
      setBotHostPlacement(botId, null);
      const pendingTimer = this.peerBotHydrateTimers.get(botId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        this.peerBotHydrateTimers.delete(botId);
      }
      this.hydratedPeerBotIds.delete(botId);
      this.hydratingPeerBotIds.delete(botId);
      this.peerBotHydrateAttempts.delete(botId);
    }

    this.setState((prev) => {
      const activeBot = prev.activeBotId
        ? prev.bots.find((b) => b.id === prev.activeBotId) ?? null
        : (prev.activeSessionId ? prev.sessionToBotIndex.get(prev.activeSessionId) ?? null : null);
      let nextBanner = prev.offlineActiveBotBanner;
      if (activeBot && evictedIds.has(activeBot.id)) {
        nextBanner = {
          botId: activeBot.id,
          name: activeBot.name || activeBot.id,
          originMachineId: activeBot.originMachineId ?? parsePeerEntityId(activeBot.id)?.machineId ?? '',
          originHostName: activeBot.originHostName ?? activeBot.hostName ?? '',
          sessionId: prev.activeSessionId ?? activeBot.chatSessionId ?? activeBot.homeSessionId ?? null,
        };
      }
      const nextChatsByBot = { ...prev.chatsByBot };
      const nextNeedsYou = { ...prev.needsYou };
      for (const id of evictedIds) {
        delete nextChatsByBot[id];
        delete nextNeedsYou[id];
      }
      return {
        ...prev,
        bots: prev.bots.filter((b) => !evictedIds.has(b.id)),
        groups: prev.groups.filter((g) => {
          const gMachine = g.originMachineId ?? parsePeerEntityId(g.id)?.machineId ?? '';
          return !(gMachine && offlineSet.has(gMachine));
        }),
        chatsByBot: nextChatsByBot,
        needsYou: nextNeedsYou,
        offlineActiveBotBanner: nextBanner,
      };
    });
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

  async setBotCloudShareExclusion(botId: string, excluded: boolean): Promise<boolean> {
    const cleanBotId = String(botId || '').trim();
    if (!cleanBotId) return false;
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    const cloudBridge = getDesktopCloudBridge();
    if (!cloudBridge || typeof cloudBridge.cloudShareSetExclusion !== 'function') {
      this.pushToast({
        message: zh ? '当前环境不支持调整云端共享排除项' : 'Cloud share exclusion is unavailable in this environment',
        tone: 'error',
      });
      return false;
    }
    const bot = this.state.bots.find((b) => b.id === cleanBotId);
    const botName = bot?.name || cleanBotId;
    try {
      const res = await cloudBridge.cloudShareSetExclusion({
        kind: 'bot',
        botId: cleanBotId,
        excluded,
      });
      if (res && typeof res === 'object') {
        const shareObj = (res.cloudShare && typeof res.cloudShare === 'object'
          ? res.cloudShare
          : (res.cloudShareState && typeof res.cloudShareState === 'object'
            ? res.cloudShareState
            : res)) as Record<string, unknown>;
        const exclusionsObj = (shareObj.exclusions && typeof shareObj.exclusions === 'object'
          ? shareObj.exclusions
          : shareObj) as Record<string, unknown>;
        const returnedIds = normalizeStringList(exclusionsObj.excludedBotIds);
        if (returnedIds !== null) {
          this.setState({ cloudShareExcludedBotIds: returnedIds });
        } else {
          this.setState((prev) => {
            const set = new Set(prev.cloudShareExcludedBotIds);
            if (excluded) set.add(cleanBotId);
            else set.delete(cleanBotId);
            return { ...prev, cloudShareExcludedBotIds: [...set] };
          });
        }
      } else {
        this.setState((prev) => {
          const set = new Set(prev.cloudShareExcludedBotIds);
          if (excluded) set.add(cleanBotId);
          else set.delete(cleanBotId);
          return { ...prev, cloudShareExcludedBotIds: [...set] };
        });
      }
      this.pushToast({
        message: excluded
          ? (zh ? `已将「${botName}」设为仅本地` : `Kept "${botName}" local only`)
          : (zh ? `已恢复「${botName}」的云端共享` : `Restored cloud sharing for "${botName}"`),
        tone: 'success',
      }, 3500);
      return true;
    } catch (err) {
      this.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      }, 5000);
      return false;
    }
  }

  private processCloudDevicesPresence(devices: readonly CloudDeviceSummary[]): boolean {
    let shouldRefreshForRecoveredPeer = false;
    const offlineMachineIds: string[] = [];
    const bannerMachineId = this.state.offlineActiveBotBanner?.originMachineId || '';
    const activeSessionMachineId = parsePeerEntityId(this.state.activeSessionId)?.machineId
      ?? parsePeerEntityId(this.state.activeBotId)?.machineId
      ?? '';
    for (const dev of devices) {
      const mId = firstNonEmptyString(dev.machineId);
      if (!mId) continue;
      const isOffline = dev.online === false
        || (typeof dev.status === 'string' && dev.status.trim().toLowerCase() === 'offline')
        || dev.cloudShareEnabled === false;
      if (isOffline) {
        offlineMachineIds.push(mId);
        this.offlinePeerMachineIds.add(mId);
      } else if (dev.online === true) {
        const wasOffline = this.offlinePeerMachineIds.delete(mId);
        if (wasOffline || (bannerMachineId && mId === bannerMachineId) || (activeSessionMachineId && mId === activeSessionMachineId)) {
          shouldRefreshForRecoveredPeer = true;
        }
      }
    }
    if (offlineMachineIds.length > 0) {
      this.evictOfflinePeerMachines(offlineMachineIds);
    }
    return shouldRefreshForRecoveredPeer;
  }

  private refreshCloudDevices(spaceId: string, expectedKey: string): void {
    const cloudBridge = getDesktopCloudBridge();
    if (!cloudBridge || typeof cloudBridge.listDevices !== 'function') return;
    if (this.cloudDevicesInFlight && this.cloudDevicesInFlightKey === expectedKey) return;
    const gen = ++this.cloudDevicesGen;
    this.cloudDevicesInFlightKey = expectedKey;
    const run = Promise.resolve(cloudBridge.listDevices({ spaceId }))
      .then((res) => {
        if (gen !== this.cloudDevicesGen) return;
        const cfg = getBotCloudProxyConfig();
        const currentSpaceId = cfg.accountHubSpaceId ?? cfg.activeSpaceId;
        const currentKey = cfg.proxyBaseUrl && currentSpaceId ? `${cfg.accountKey ?? ''}|${currentSpaceId}` : null;
        if (currentKey !== expectedKey) return;
        const devices = extractCloudDevicesList(res);
        this.cloudDevicesContextKey = expectedKey;
        if (devices === null) return;
        this.setState((prev) => ({ ...prev, cloudDevices: devices }));
        if (devices.length > 0) {
          const shouldRefreshForRecoveredPeer = this.processCloudDevicesPresence(devices);
          if (shouldRefreshForRecoveredPeer && this.started) {
            void this.refresh();
          }
        }
      })
      .catch(() => {
        /* Keep existing bots/devices state if listDevices probe fails. */
      })
      .finally(() => {
        if (this.cloudDevicesInFlight === run) {
          this.cloudDevicesInFlight = null;
          this.cloudDevicesInFlightKey = null;
        }
      });
    this.cloudDevicesInFlight = run;
  }

  applyCloudRuntimeState(rawState: Record<string, unknown> | null | undefined): void {
    const signedIn = Boolean(rawState?.signedIn);
    const deviceState = rawState?.deviceState as Record<string, unknown> | string | undefined;
    const access = evaluateCloudDeviceAccess(signedIn, deviceState);
    const rawProxyBaseUrl = typeof rawState?.proxyBaseUrl === 'string' && rawState.proxyBaseUrl.trim()
      ? rawState.proxyBaseUrl.trim()
      : null;
    const proxyBaseUrl = access.canBrowseCloud && rawProxyBaseUrl ? rawProxyBaseUrl : null;
    const verifiedHubSpaceId = proxyBaseUrl ? resolveVerifiedAccountHubSpaceIdFromState(rawState) : null;
    const rawActiveSpaceId = typeof rawState?.activeSpaceId === 'string' && rawState.activeSpaceId.trim()
      ? rawState.activeSpaceId.trim()
      : null;

    let activeSpaceId: string | null = null;
    let activeTeamSpaceId: string | null = null;
    if (proxyBaseUrl) {
      if (access.canUseActiveTeamSpace) {
        activeSpaceId = rawActiveSpaceId ?? verifiedHubSpaceId;
        activeTeamSpaceId = rawActiveSpaceId && rawActiveSpaceId !== verifiedHubSpaceId
          ? rawActiveSpaceId
          : null;
      } else if (verifiedHubSpaceId) {
        // Read-only cloud Bot browsing on broken / unpaired / orphaned device states:
        // mount verified Account Hub only, keep Team Space gated.
        activeSpaceId = verifiedHubSpaceId;
        activeTeamSpaceId = null;
      } else if (rawActiveSpaceId && !isSpaceExplicitlyTeam(rawState, rawActiveSpaceId)) {
        // Legacy server / snapshot without accountHubSpaceId: allow non-team read-only browsing.
        activeSpaceId = rawActiveSpaceId;
        activeTeamSpaceId = null;
      }
    }

    const userObj = rawState?.user as Record<string, unknown> | null | undefined;
    const accountKey = signedIn
      ? `${String(rawState?.serverOrigin ?? '')}|${String(userObj?.id ?? userObj?.userId ?? userObj?.email ?? '')}`
      : null;

    const shareRaw = rawState?.cloudShare && typeof rawState.cloudShare === 'object'
      ? (rawState.cloudShare as Record<string, unknown>)
      : (rawState?.cloudShareState && typeof rawState.cloudShareState === 'object'
        ? (rawState.cloudShareState as Record<string, unknown>)
        : null);
    const shareExclusions = shareRaw?.exclusions && typeof shareRaw.exclusions === 'object'
      ? (shareRaw.exclusions as Record<string, unknown>)
      : shareRaw;
    const selfMachineId = signedIn
      ? firstNonEmptyString(
        rawState?.selfMachineId,
        rawState?.machineId,
        shareRaw?.machineId,
        typeof deviceState === 'object' && deviceState !== null ? deviceState.machineId : undefined,
        this.state.selfMachineId,
      )
      : null;
    const cloudShareEnabled = signedIn
      ? (shareRaw && typeof shareRaw.enabled === 'boolean'
        ? (shareRaw.enabled && shareRaw.corrupt !== true)
        : (typeof rawState?.cloudShareEnabled === 'boolean'
          ? rawState.cloudShareEnabled
          : this.state.cloudShareEnabled))
      : false;
    const parsedExcludedBotIds = signedIn
      ? (normalizeStringList(shareExclusions?.excludedBotIds)
        ?? normalizeStringList(rawState?.cloudShareExcludedBotIds)
        ?? this.state.cloudShareExcludedBotIds)
      : [];
    const accountChanged = accountKey !== this.lastCloudAccountKey;
    this.lastCloudAccountKey = accountKey;
    const parsedDevices = signedIn && proxyBaseUrl ? extractCloudDevicesList(rawState) : [];
    const nextCloudDevices = parsedDevices !== null
      ? parsedDevices
      : (signedIn && proxyBaseUrl && !accountChanged ? this.state.cloudDevices : []);

    const changed = setBotCloudProxyConfig({
      proxyBaseUrl,
      activeSpaceId,
      accountHubSpaceId: verifiedHubSpaceId,
      activeTeamSpaceId,
      accountKey,
    });

    const selfMachineChanged = selfMachineId !== this.state.selfMachineId;
    const shouldDropCloudBots = !signedIn || !proxyBaseUrl || accountChanged;
    if (shouldDropCloudBots) {
      this.offlinePeerMachineIds.clear();
    }
    const droppedBotIds = shouldDropCloudBots
      ? new Set(
        this.state.bots
          .filter((b) => isBotLivePeer(b) || (b.activeHostKind && b.activeHostKind !== 'local') || Boolean(b.spaceId))
          .map((b) => b.id),
      )
      : new Set<string>();
    for (const botId of droppedBotIds) {
      setBotHostPlacement(botId, null);
    }
    this.setState((prev) => {
      const sameExcluded = prev.cloudShareExcludedBotIds.length === parsedExcludedBotIds.length
        && prev.cloudShareExcludedBotIds.every((id, idx) => id === parsedExcludedBotIds[idx]);
      const nextBots = droppedBotIds.size > 0
        ? prev.bots.filter((b) => !droppedBotIds.has(b.id))
        : prev.bots;
      const nextGroups = shouldDropCloudBots
        ? prev.groups.filter((g) => !g.spaceId && (!g.activeHostKind || g.activeHostKind === 'local') && !g.originMachineId && !parsePeerEntityId(g.id))
        : prev.groups;
      const nextBanner = shouldDropCloudBots ? null : prev.offlineActiveBotBanner;
      const dropActiveSession = shouldDropCloudBots && Boolean(prev.activeSessionId?.startsWith('cloud:'));
      const dropActiveBot = shouldDropCloudBots && Boolean(
        (prev.activeBotId && (droppedBotIds.has(prev.activeBotId) || parsePeerEntityId(prev.activeBotId)))
        || dropActiveSession,
      );
      const dropActiveGroup = shouldDropCloudBots && Boolean(
        prev.activeGroupId && !nextGroups.some((g) => g.id === prev.activeGroupId),
      );
      const nextActiveBotId = dropActiveBot ? null : prev.activeBotId;
      const nextActiveSessionId = (dropActiveSession || dropActiveBot) ? null : prev.activeSessionId;
      const nextActiveGroupId = dropActiveGroup ? null : prev.activeGroupId;
      let nextChatsByBot = prev.chatsByBot;
      let nextNeedsYou = prev.needsYou;
      if (droppedBotIds.size > 0) {
        nextChatsByBot = { ...prev.chatsByBot };
        nextNeedsYou = { ...prev.needsYou };
        for (const id of droppedBotIds) {
          delete nextChatsByBot[id];
          delete nextNeedsYou[id];
        }
      }
      if (
        prev.activeCloudSpaceId === activeSpaceId
        && prev.accountHubSpaceId === verifiedHubSpaceId
        && prev.activeTeamSpaceId === activeTeamSpaceId
        && prev.selfMachineId === selfMachineId
        && prev.cloudShareEnabled === cloudShareEnabled
        && sameExcluded
        && prev.cloudDevices === nextCloudDevices
        && nextBots === prev.bots
        && nextGroups.length === prev.groups.length
        && nextBanner === prev.offlineActiveBotBanner
        && nextActiveBotId === prev.activeBotId
        && nextActiveSessionId === prev.activeSessionId
        && nextActiveGroupId === prev.activeGroupId
      ) {
        return prev;
      }
      return {
        ...prev,
        activeCloudSpaceId: activeSpaceId,
        accountHubSpaceId: verifiedHubSpaceId,
        activeTeamSpaceId,
        selfMachineId,
        cloudShareEnabled,
        cloudShareExcludedBotIds: parsedExcludedBotIds,
        cloudDevices: nextCloudDevices,
        bots: nextBots,
        groups: nextGroups,
        chatsByBot: nextChatsByBot,
        needsYou: nextNeedsYou,
        offlineActiveBotBanner: nextBanner,
        activeBotId: nextActiveBotId,
        activeSessionId: nextActiveSessionId,
        activeGroupId: nextActiveGroupId,
      };
    });

    const devicesSpaceId = verifiedHubSpaceId ?? activeSpaceId;
    const nextDevicesKey = signedIn && proxyBaseUrl && devicesSpaceId
      ? `${accountKey ?? ''}|${devicesSpaceId}`
      : null;
    if (!nextDevicesKey) {
      this.cloudDevicesGen += 1;
      this.cloudDevicesContextKey = null;
      this.cloudDevicesInFlight = null;
      this.cloudDevicesInFlightKey = null;
    } else if (parsedDevices !== null) {
      this.cloudDevicesGen += 1;
      this.cloudDevicesContextKey = nextDevicesKey;
    } else if (nextDevicesKey !== this.cloudDevicesContextKey || changed) {
      this.refreshCloudDevices(devicesSpaceId, nextDevicesKey);
    }

    // Immediately evict any peer bots whose source device went offline or disabled sharing.
    const shouldRefreshForRecoveredPeer = proxyBaseUrl && parsedDevices && parsedDevices.length > 0
      ? this.processCloudDevicesPresence(parsedDevices)
      : false;

    if ((changed || selfMachineChanged || shouldRefreshForRecoveredPeer) && this.started) {
      if (changed) {
        this.syncSseStreams();
      }
      void this.refresh();
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const cloudBridge = getDesktopCloudBridge();
    if (cloudBridge) {
      if (typeof cloudBridge.onStateChanged === 'function') {
        const unsub = cloudBridge.onStateChanged((next) => this.applyCloudRuntimeState(next));
        this.unsubCloudState = typeof unsub === 'function' ? unsub : null;
      }
      if (typeof cloudBridge.getState === 'function') {
        void Promise.resolve(cloudBridge.getState())
          .then((snap) => this.applyCloudRuntimeState(snap))
          .catch(() => { /* Keep local bots running when cloud state probe fails. */ });
      }
      const probeShare = typeof cloudBridge.cloudShareGet === 'function'
        ? cloudBridge.cloudShareGet
        : (typeof cloudBridge.cloudShareStatus === 'function' ? cloudBridge.cloudShareStatus : null);
      if (probeShare) {
        void Promise.resolve(probeShare())
          .then((res) => this.applyCloudSharePayload(res))
          .catch(() => { /* Cloud sharing status probe is optional. */ });
      }
    }
    this.unsubEpochDrift = onBotEpochDrift(() => {
      if (this.started) void this.refresh();
    });
    this.unsubStaleLeaseEpoch = onStaleLeaseEpoch((info) => {
      this.handleStaleLeaseEpoch(info);
    });
    this.unsubOutboundPending = onOutboundPendingReconcile((info) => {
      this.handleOutboundPendingReconcile(info);
    });
    void this.refresh();
    this.syncSseStreams();
  }

  stop(): void {
    this.started = false;
    this.cloudDevicesGen += 1;
    this.cloudDevicesContextKey = null;
    this.cloudDevicesInFlight = null;
    this.cloudDevicesInFlightKey = null;
    this.lastCloudAccountKey = null;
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
    this.unsubEpochDrift?.();
    this.unsubEpochDrift = null;
    this.unsubStaleLeaseEpoch?.();
    this.unsubStaleLeaseEpoch = null;
    this.unsubOutboundPending?.();
    this.unsubOutboundPending = null;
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
    this.staleToastAtByBot.clear();
    this.deletedBotTimestamps.clear();
  }

  private isBotDeletingOrRecentlyDeleted(botId?: string): boolean {
    if (!botId) return false;
    if (this.deletingBotIds.has(botId)) return true;
    const deletedAt = this.deletedBotTimestamps.get(botId);
    if (deletedAt === undefined) return false;
    const now = Date.now();
    if (now - deletedAt > 15_000) {
      this.deletedBotTimestamps.delete(botId);
      return false;
    }
    return !this.state.bots.some((b) => b.id === botId);
  }

  private handleStaleLeaseEpoch(info: StaleLeaseEpochInfo): void {
    if (info.method !== RPC_METHODS.DELETE && this.isBotDeletingOrRecentlyDeleted(info.botId)) {
      return;
    }
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    if (info.botId && (info.authoritativeHostKind || typeof info.authoritativeEpoch === 'number')) {
      const nextHostState = normalizeHostState(info.hostState)
        ?? (info.authoritativeHostKind && info.authoritativeHostKind !== info.hostKind ? 'taken_over' : undefined);
      this.applyReconcileSummary({
        botId: info.botId,
        ...(info.authoritativeHostKind ? { activeHostKind: info.authoritativeHostKind } : {}),
        ...(info.authoritativeSpaceId !== undefined ? { spaceId: info.authoritativeSpaceId } : {}),
        ...(typeof info.authoritativeEpoch === 'number' ? { placementEpoch: info.authoritativeEpoch } : {}),
        ...(info.activeRawSessionId ? { activeRawSessionId: info.activeRawSessionId } : {}),
        ...(nextHostState ? { hostState: nextHostState } : {}),
      });
    }
    const takenOver = info.hostState === 'taken_over'
      || (info.authoritativeHostKind === 'cloud-sandbox' && info.hostKind === 'local');
    const toastKey = info.botId ?? '__global__';
    const now = Date.now();
    const lastToastAt = this.staleToastAtByBot.get(toastKey) ?? 0;
    if (now - lastToastAt >= 4000) {
      this.staleToastAtByBot.set(toastKey, now);
      this.pushToast({
        message: takenOver
          ? (zh ? '本机离线后该队友已由云端接管，已自动切换到云端运行。' : 'The teammate was taken over by the cloud while this computer was offline and is now running in the cloud.')
          : (zh ? '运行位置已更新，已自动切换到最新设备。' : 'The run host was updated and the teammate switched to the latest host.'),
        tone: 'info',
      }, 5000);
    }
    if (this.started) {
      void this.refresh();
    }
  }

  private handleOutboundPendingReconcile(info: OutboundPendingReconcileInfo): void {
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    if (info.botId) {
      const existing = this.state.bots.find((b) => b.id === info.botId);
      const nextCount = typeof info.pendingCount === 'number'
        ? Math.max(1, Math.floor(info.pendingCount))
        : (existing?.pendingReconcileOutboundCount ?? 0) + 1;
      this.applyReconcileSummary({
        botId: info.botId,
        hostState: 'reconcile_pending',
        pendingReconcileOutboundCount: nextCount,
      });
    }
    this.pushToast({
      message: zh
        ? '外部消息发送结果未知，已暂停自动重发，请稍后人工确认。'
        : 'Some external messages have unknown outcomes. Auto-retry is paused pending manual confirmation.',
      tone: 'info',
    }, 6000);
  }

  applyReconcileSummary(summary: BotReconcileSummary): BotRecord | null {
    const cleanId = String(summary?.botId || '').trim();
    if (!cleanId) return null;
    const prevBot = this.state.bots.find((b) => b.id === cleanId) ?? null;

    const nextHostKind: BotHostKind = summary.activeHostKind
      ?? prevBot?.activeHostKind
      ?? getBotHostPlacement(cleanId)?.hostKind
      ?? 'local';
    const nextSpaceId = nextHostKind === 'local'
      ? null
      : (summary.spaceId !== undefined
        ? summary.spaceId
        : (prevBot?.spaceId ?? getBotHostPlacement(cleanId)?.spaceId ?? this.state.activeCloudSpaceId ?? null));
    const rawEpoch = summary.placementEpoch ?? prevBot?.placementEpoch ?? getBotHostPlacement(cleanId)?.placementEpoch;
    const nextEpoch = typeof rawEpoch === 'number' && Number.isFinite(rawEpoch) && rawEpoch >= 1
      ? Math.floor(rawEpoch)
      : undefined;

    const draftCount = normalizeNonNegativeCount(summary.pendingDraftCount) ?? prevBot?.pendingDraftCount ?? 0;
    const conflictCount = normalizeNonNegativeCount(summary.pendingConflictCount) ?? prevBot?.pendingConflictCount ?? 0;
    const outboundCount = normalizeNonNegativeCount(summary.pendingReconcileOutboundCount)
      ?? prevBot?.pendingReconcileOutboundCount
      ?? 0;
    const checkpointAt = summary.lastConfirmedCheckpointAtMs !== undefined
      ? summary.lastConfirmedCheckpointAtMs
      : (prevBot?.lastConfirmedCheckpointAtMs ?? null);

    let resolvedHostState = normalizeHostState(summary.hostState);
    if (resolvedHostState === undefined) {
      if (draftCount > 0 || conflictCount > 0 || outboundCount > 0) {
        resolvedHostState = 'reconcile_pending';
      } else {
        resolvedHostState = normalizeHostState(prevBot?.hostState) ?? 'active';
      }
    }

    const nextRawSessionId = typeof summary.activeRawSessionId === 'string' && summary.activeRawSessionId.trim()
      ? summary.activeRawSessionId.trim()
      : (prevBot?.activeRawSessionId ?? null);
    const nextUiSessionId = nextRawSessionId
      ? (nextHostKind === 'local'
        ? stripCloudSessionPrefix(nextRawSessionId)
        : encodeCloudSessionId(nextSpaceId, nextRawSessionId))
      : null;

    setBotHostPlacement(cleanId, {
      botId: cleanId,
      hostKind: nextHostKind,
      spaceId: nextSpaceId,
      ...(nextEpoch !== undefined ? { placementEpoch: nextEpoch } : {}),
      hostState: resolvedHostState ?? 'active',
      activeRawSessionId: nextRawSessionId,
    });

    if (!prevBot) {
      return null;
    }

    const updatedBot: BotRecord = {
      ...prevBot,
      activeHostKind: nextHostKind,
      spaceId: nextSpaceId,
      ...(nextEpoch !== undefined ? { placementEpoch: nextEpoch } : {}),
      hostState: resolvedHostState ?? 'active',
      pendingDraftCount: draftCount,
      pendingConflictCount: conflictCount,
      pendingReconcileOutboundCount: outboundCount,
      lastConfirmedCheckpointAtMs: checkpointAt,
      ...(nextRawSessionId ? { activeRawSessionId: nextRawSessionId } : {}),
      ...(nextUiSessionId ? { chatSessionId: nextUiSessionId, homeSessionId: nextUiSessionId } : {}),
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
    const offlineMachine = scope.offlineMachineId
      ?? (scope.kinds?.includes('peer/offline') ? scope.originMachineId : null);
    if (offlineMachine) {
      this.evictOfflinePeerMachines([offlineMachine]);
    }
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
      const cfg = getBotCloudProxyConfig();
      const mountedCloudSpaces = getMountedCloudSpaces(cfg);
      const localPromise = callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, { hostKind: 'local' });
      const cloudPromises = mountedCloudSpaces.map((spaceId) => (
        callBotRpc<BotListPayload>(RPC_METHODS.LIST, {}, { hostKind: 'cloud-sandbox', spaceId })
          .then((payload) => ({ spaceId, payload }))
          .catch(() => ({ spaceId, payload: null as BotListPayload | null }))
      ));
      const [localPayload, ...cloudResults] = await Promise.all([localPromise, ...cloudPromises]);
      if (gen !== this.refreshGen) return;
      if (startVersion !== this.editVersion) { this.scheduleRefresh(); return; }
      const snapshots: HostBotSnapshot[] = [{ hostKind: 'local', spaceId: null, payload: localPayload }];
      for (const { spaceId, payload } of cloudResults) {
        if (payload) {
          snapshots.push({ hostKind: 'cloud-sandbox', spaceId, payload });
        } else {
          // Transient outage for this cloud space: preserve cloud-sandbox bots only,
          // NEVER retain offline `device-shared` peer bots as ghosts.
          const preservedCloudBots = this.state.bots.filter(
            (b) => b.activeHostKind
              && b.activeHostKind !== 'local'
              && !isBotLivePeer(b)
              && b.spaceId === spaceId,
          );
          if (preservedCloudBots.length > 0) {
            const preservedChats: Record<string, BotChatTree> = {};
            for (const b of preservedCloudBots) {
              if (this.state.chatsByBot[b.id]) preservedChats[b.id] = this.state.chatsByBot[b.id];
            }
            snapshots.push({
              hostKind: 'cloud-sandbox',
              spaceId,
              payload: { bots: preservedCloudBots, chatsByBot: preservedChats },
            });
          }
        }
      }
      const merged = snapshots.length > 1
        ? mergeHostBotLists(snapshots, { selfMachineId: this.state.selfMachineId })
        : localPayload;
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
    // Prune stale placements for `device-shared` peer bots that went offline.
    for (const prevBot of this.state.bots) {
      if (isBotLivePeer(prevBot) && !deduped.has(prevBot.id)) {
        setBotHostPlacement(prevBot.id, null);
      }
    }
    const placements: BotHostPlacement[] = sortedBots.map((bot) => {
      const epoch = resolveEpoch(bot);
      const hostKind: BotHostKind = bot.activeHostKind ?? (isBotLivePeer(bot) ? 'device-shared' : 'local');
      return {
        botId: bot.id,
        hostKind,
        spaceId: hostKind !== 'local'
          ? (bot.spaceId ?? (hostKind === 'device-shared' ? this.state.accountHubSpaceId : null) ?? this.state.activeCloudSpaceId)
          : null,
        hostId: bot.activeHostId ?? bot.hostId ?? null,
        ...(epoch !== undefined ? { placementEpoch: epoch } : {}),
        snapshotRevision: typeof bot.snapshotRevision === 'number'
          ? bot.snapshotRevision
          : (typeof bot.placement?.snapshotRevision === 'number' ? bot.placement.snapshotRevision : undefined),
        hostState: bot.hostState ?? bot.placement?.hostState ?? null,
        activeRawSessionId: bot.activeRawSessionId ?? null,
        homeLogicalChatId: bot.homeLogicalChatId ?? null,
        currentRootDigest: bot.currentRootDigest ?? bot.placement?.currentRootDigest ?? null,
      };
    });
    setBotHostPlacements(placements);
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
        if (prevActiveBot && isBotLivePeer(prevActiveBot) && Boolean(getBotCloudProxyConfig().proxyBaseUrl)) {
          nextBanner = {
            botId: prevActiveBot.id,
            name: prevActiveBot.name || prevActiveBot.id,
            originMachineId: prevActiveBot.originMachineId ?? parsePeerEntityId(prevActiveBot.id)?.machineId ?? '',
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
        ...(effectiveSpaceId ? {
          chatSessionId: encodeCloudSessionId(effectiveSpaceId, safeRaw.chatSessionId ?? safeRaw.activeRawSessionId),
          homeSessionId: encodeCloudSessionId(effectiveSpaceId, safeRaw.homeSessionId ?? safeRaw.activeRawSessionId),
        } : {}),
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

  private async applyBotSwitchOutcome(
    bot: BotRecord,
    direction: 'toCloud' | 'toLocal',
    rawOutcome: Record<string, unknown>,
  ): Promise<{ ok: boolean; state: string; operationId?: string }> {
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    const state = String(rawOutcome?.state ?? '').trim();
    const operationId = typeof rawOutcome?.operationId === 'string' ? rawOutcome.operationId.trim() : '';
    const spaceId = typeof rawOutcome?.spaceId === 'string' && rawOutcome.spaceId.trim()
      ? rawOutcome.spaceId.trim()
      : (bot.spaceId ?? this.state.activeCloudSpaceId ?? '');

    if (state === 'UNKNOWN_PENDING_CONFIRMATION' || rawOutcome?.confirmationPending === true) {
      this.setState((prev) => ({
        ...prev,
        switchingBotIds: {
          ...prev.switchingBotIds,
          [bot.id]: { state: 'confirming', direction, operationId, spaceId },
        },
      }));
      this.pushToast({
        message: zh ? '正在确认切换结果…' : 'Confirming switch result…',
        tone: 'info',
      }, 6000);
      return { ok: false, state: 'UNKNOWN_PENDING_CONFIRMATION', operationId };
    }

    this.clearBotSwitchProgress(bot.id);

    if (state !== 'COMMITTED' && rawOutcome?.ok !== true) {
      const errorCode = String(rawOutcome?.errorCode ?? '');
      const errorMessage = String(rawOutcome?.errorMessage ?? rawOutcome?.error ?? '');
      this.pushToast({
        message: this.formatSwitchErrorMessage(errorCode, errorMessage),
        tone: 'error',
      }, 6000);
      return { ok: false, state: state || 'ABORTED', operationId };
    }

    const placementObj = (rawOutcome?.placement && typeof rawOutcome.placement === 'object'
      ? rawOutcome.placement
      : {}) as Record<string, unknown>;
    const nextHostKind: BotHostKind = direction === 'toCloud' ? 'cloud-sandbox' : 'local';
    const nextSpaceId = nextHostKind === 'local'
      ? null
      : (typeof placementObj.spaceId === 'string' && placementObj.spaceId.trim() ? placementObj.spaceId.trim() : spaceId || null);
    const nextEpoch = typeof placementObj.leaseEpoch === 'number'
      ? placementObj.leaseEpoch
      : (typeof placementObj.placementEpoch === 'number'
        ? placementObj.placementEpoch
        : (bot.placementEpoch ?? 0) + 1);
    const nextRawSessionId = String(
      placementObj.activeRawSessionId
      ?? (rawOutcome?.verifiedReceipt as Record<string, unknown> | undefined)?.rawSessionId
      ?? (rawOutcome?.activationResult as Record<string, unknown> | undefined)?.rawSessionId
      ?? '',
    ).trim();
    const nextUiSessionId = nextRawSessionId
      ? (nextHostKind === 'local' ? stripCloudSessionPrefix(nextRawSessionId) : encodeCloudSessionId(nextSpaceId, nextRawSessionId))
      : null;

    setBotHostPlacement(bot.id, {
      botId: bot.id,
      hostKind: nextHostKind,
      spaceId: nextSpaceId,
      placementEpoch: nextEpoch,
      activeRawSessionId: nextRawSessionId || null,
      hostState: 'active',
    });

    this.setState((prev) => ({
      ...prev,
      bots: prev.bots.map((item) => (item.id === bot.id
        ? {
          ...item,
          activeHostKind: nextHostKind,
          spaceId: nextSpaceId,
          placementEpoch: nextEpoch,
          hostState: 'active',
          ...(nextUiSessionId ? { chatSessionId: nextUiSessionId, homeSessionId: nextUiSessionId } : {}),
        }
        : item)),
    }));

    this.pushToast({
      message: zh
        ? (direction === 'toCloud' ? `已将「${bot.name}」切换到云端` : `已将「${bot.name}」切换回本机`)
        : (direction === 'toCloud' ? `Switched ${bot.name} to the cloud` : `Switched ${bot.name} back to local`),
      tone: 'success',
    }, 4000);

    if (nextUiSessionId && this.state.activeBotId === bot.id) {
      try {
        this.host.openSession?.(nextUiSessionId, buildOpenSessionOptions({
          ...bot,
          activeHostKind: nextHostKind,
          spaceId: nextSpaceId,
        }, bot.id, 'dsh-bots:home'));
      } catch {
        this.pushToast({
          message: zh ? '切换已完成，请重新点击队友打开会话。' : 'Switch completed; click the teammate to open the session.',
          tone: 'info',
        }, 4000);
      }
    }
    void this.refresh();
    return { ok: true, state: 'COMMITTED', operationId };
  }

  async triggerBotHostSwitch(
    botId: string,
    targetHost: 'cloud-sandbox' | 'local',
  ): Promise<{ ok: boolean; state: string; operationId?: string }> {
    return this.switchBotHost(botId, targetHost);
  }

  async switchBotHost(
    botId: string,
    targetHost: 'cloud-sandbox' | 'local',
  ): Promise<{ ok: boolean; state: string; operationId?: string }> {
    const zh = normalizeLocale(detectBrowserLocale()) === 'zh-CN';
    const bot = this.state.bots.find((item) => item.id === botId);
    if (!bot) return { ok: false, state: 'ABORTED' };
    if (this.state.switchingBotIds[botId]) {
      return { ok: false, state: 'SWITCHING' };
    }
    const cloudBridge = getDesktopCloudBridge();
    if (!cloudBridge || typeof cloudBridge.startCloudSwitch !== 'function') {
      this.pushToast({
        message: zh ? '当前桌面环境不支持切换运行位置。' : 'Switching hosts is unavailable in this desktop environment.',
        tone: 'error',
      });
      return { ok: false, state: 'ABORTED' };
    }
    const direction: 'toCloud' | 'toLocal' = targetHost === 'cloud-sandbox' ? 'toCloud' : 'toLocal';
    const spaceId = bot.spaceId ?? this.state.activeCloudSpaceId ?? getBotCloudProxyConfig().activeSpaceId ?? '';
    if (!spaceId) {
      this.pushToast({
        message: zh ? '请先在账号设置中登录并选择云端工作区' : 'Sign in and select a cloud workspace first',
        tone: 'error',
      });
      return { ok: false, state: 'ABORTED' };
    }

    this.setState((prev) => ({
      ...prev,
      switchingBotIds: {
        ...prev.switchingBotIds,
        [botId]: { state: 'switching', direction, spaceId },
      },
    }));

    const sourceRawSessionId = stripCloudSessionPrefix(bot.activeRawSessionId ?? bot.chatSessionId ?? bot.homeSessionId);
    const requestId = `botsw_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    try {
      const outcome = await cloudBridge.startCloudSwitch({
        requestId,
        resourceKind: 'bot',
        resourceId: bot.id,
        botId: bot.id,
        spaceId,
        direction: direction === 'toCloud' ? 'local-to-cloud' : 'cloud-to-local',
        source: direction === 'toCloud' ? 'local' : 'cloud-sandbox',
        target: targetHost,
        ...(sourceRawSessionId ? { sourceRawSessionId, sessionId: sourceRawSessionId } : {}),
        ...(typeof bot.placementEpoch === 'number' ? { sourceEpoch: bot.placementEpoch } : {}),
        title: bot.name,
      });
      return await this.applyBotSwitchOutcome(bot, direction, outcome ?? {});
    } catch (err) {
      this.clearBotSwitchProgress(botId);
      const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
        ? String((err as { code: string }).code)
        : '';
      const msg = err instanceof Error ? err.message : String(err);
      this.pushToast({ message: this.formatSwitchErrorMessage(code, msg), tone: 'error' }, 6000);
      return { ok: false, state: 'ABORTED' };
    }
  }

  async reconcileBotSwitch(botId: string): Promise<{ ok: boolean; state: string; operationId?: string }> {
    const progress = this.state.switchingBotIds[botId];
    const bot = this.state.bots.find((item) => item.id === botId);
    const cloudBridge = getDesktopCloudBridge();
    if (!progress?.operationId || !bot || !cloudBridge?.getCloudSwitch) {
      return { ok: false, state: 'UNKNOWN_PENDING_CONFIRMATION' };
    }
    try {
      const outcome = await cloudBridge.getCloudSwitch({
        operationId: progress.operationId,
        ...(progress.spaceId ? { spaceId: progress.spaceId } : {}),
      });
      return await this.applyBotSwitchOutcome(bot, progress.direction, outcome ?? {});
    } catch {
      return { ok: false, state: 'UNKNOWN_PENDING_CONFIRMATION', operationId: progress.operationId };
    }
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
        const bot = this.state.bots.find((b) => b.id === botId);
        const placement = getBotHostPlacement(botId);
        const hostKind: BotHostKind = bot?.activeHostKind ?? placement?.hostKind ?? 'local';
        const spaceId = hostKind === 'local' ? null : (bot?.spaceId ?? placement?.spaceId ?? null);
        const projected = mapChatTreeForHost({ ...tree, botId }, botId, hostKind, spaceId) ?? { ...tree, botId };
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
      setBotHostPlacement(botId, null);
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
  ): { hostKind?: BotHostKind; spaceId?: string | null } {
    const cleanGroupId = typeof groupId === 'string' ? groupId.trim() : '';
    const existing = cleanGroupId
      ? this.state.groups.find((g) => g.id === cleanGroupId) ?? null
      : null;
    if (cleanGroupId && parsePeerEntityId(cleanGroupId)) {
      return {
        hostKind: 'device-shared',
        spaceId: existing?.spaceId ?? this.state.accountHubSpaceId ?? this.state.activeCloudSpaceId ?? null,
      };
    }
    if (existing?.activeHostKind && existing.activeHostKind !== 'local') {
      return {
        hostKind: existing.activeHostKind,
        spaceId: existing.spaceId ?? this.state.accountHubSpaceId ?? this.state.activeCloudSpaceId ?? null,
      };
    }
    if (Array.isArray(botIds)) {
      for (const id of botIds) {
        if (parsePeerEntityId(id)) {
          return {
            hostKind: 'device-shared',
            spaceId: this.state.accountHubSpaceId ?? this.state.activeCloudSpaceId ?? null,
          };
        }
        const placement = getBotHostPlacement(id);
        if (placement && placement.hostKind !== 'local') {
          return { hostKind: placement.hostKind, spaceId: placement.spaceId ?? null };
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
