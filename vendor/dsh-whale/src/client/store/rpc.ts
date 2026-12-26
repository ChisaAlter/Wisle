// HTTP JSON-RPC client, SSE event subscription, and mascot/avatar asset loaders for WhaleIsle Bots.

import {
  DEFAULT_BOT_AVATAR_COLOR,
  normalizeBotAvatarColor,
  tintMascotSvg,
} from '../../shared/bot-avatar-color.js';
import {
  BOT_CHANGE_KINDS,
  BOT_VIEW_KINDS,
  BOT_WORK_KINDS,
  RPC_METHODS as SHARED_RPC_METHODS,
  botChangeBotIds,
  botChangeConcerns,
  readBotChangeScope,
} from '../../shared/bot-rpc-methods.js';
import {
  findPeerEntityInParams,
  getMountedCloudSpaces,
  isPeerEntityId,
  parsePeerEntityId,
  type ParsedPeerEntityId,
} from './peer-routing';

export {
  findPeerEntityInParams,
  getMountedCloudSpaces,
  isPeerEntityId,
  parsePeerEntityId,
  type ParsedPeerEntityId,
};

const sharedMethods = SHARED_RPC_METHODS as Record<string, string>;

export const RPC_METHODS = Object.freeze({
  ...SHARED_RPC_METHODS,
  GROUPS_ITEMS: sharedMethods.GROUP_ITEMS_LIST ?? 'bots.groups.items',
  GROUP_ITEMS_LIST: sharedMethods.GROUP_ITEMS_LIST ?? 'bots.groups.items',
  CHAT_DELETE: sharedMethods.CHAT_DELETE ?? 'bots.chat.delete',
  WORK_STOP: sharedMethods.WORK_STOP ?? 'bots.work.stop',
  WORK_DIFF: sharedMethods.WORK_DIFF ?? 'bots.work.diff',
  WORK_MERGE: sharedMethods.WORK_MERGE ?? 'bots.work.merge',
  WORK_DISCARD: sharedMethods.WORK_DISCARD ?? 'bots.work.discard',
  KICKOFF_DISMISS: sharedMethods.KICKOFF_DISMISS ?? 'bots.kickoff.dismiss',
} as const);

export type BotRpcMethodName = (typeof RPC_METHODS)[keyof typeof RPC_METHODS];

export {
  BOT_CHANGE_KINDS,
  BOT_VIEW_KINDS,
  BOT_WORK_KINDS,
  botChangeBotIds,
  botChangeConcerns,
  readBotChangeScope,
};

export type BotDotState =
  | 'idle'
  | 'working'
  | 'monitoring'
  | 'permission'
  | 'failed'
  | 'unconfirmed'
  | 'waiting'
  | 'paused'
  | 'disconnected';

export type BotSidebarSort = 'manual' | 'smart' | 'recent' | 'name';

export type BotSidebarDisplayMode = 'list' | 'icons';

export interface BotSidebarView {
  sortBy: BotSidebarSort;
  displayMode: BotSidebarDisplayMode;
  hidePausedBots: boolean;
  hideSleepingWorkers: boolean;
}

export interface BotNotifications {
  needsPermission?: boolean;
  taskComplete?: boolean;
  couldNotFinish?: boolean;
}

export interface BotKickoffScanItem {
  id?: string;
  label: string;
  done: boolean;
  detail?: string;
}

export type BotKickoffFailureKind =
  | 'model'
  | 'quota'
  | 'service'
  | 'busy'
  | 'request'
  | 'interrupted';

export interface BotKickoffState {
  status?: 'pending' | 'running' | 'ready' | 'failed';
  step?: 'create' | 'start' | 'first-message' | 'done';
  error?: string | null;
  failure?: BotKickoffFailureKind | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  errorDetail?: string | null;
  retryAfterMs?: number | null;
  prompt?: string | null;
  attemptId?: string;
  sessionId?: string | null;
  startedAt?: number;
  updatedAt?: number;
  scanItems?: BotKickoffScanItem[];
}

export interface BotWaitEntry {
  id?: string;
  label: string;
  by?: number;
}

export interface BotUsageLimitInfo {
  place?: string | null;
  text?: string | null;
  at?: number;
}

export interface BotActivityLineObject {
  kind: string;
  text?: string | null;
  host?: string | null;
  place?: { source?: string | null; label: string } | string | null;
  count?: number;
  at?: number | null;
  wait?: BotWaitEntry;
  more?: number;
}

export interface BotWorkerRow {
  id?: string;
  dispatchId?: string;
  taskId?: string;
  workspaceId?: string;
  worktreePath?: string;
  repoRoot?: string;
  branch?: string;
  sessionId?: string;
  title?: string;
  label?: string;
  state: 'queued' | 'preparing' | 'verifying' | 'running' | 'working' | 'needs-you' | 'parked' | 'failed' | 'done' | 'sleeping' | 'unreachable';
  parkedReason?: string | null;
  parkedDeadline?: number | null;
  createdAt?: number;
  closedAt?: number;
  startedAt?: number;
  settledAt?: number;
  updatedAt?: number;
  statusText?: string;
}

export interface BotChatRow {
  chatId: string;
  sessionId: string;
  title?: string;
  origin: string;
  closed?: boolean;
  unread?: boolean;
  live?: 'idle' | 'replying' | 'needs-you' | 'usage-limit';
  statusText?: string;
  lastMessageText?: string;
  lastActiveAt?: number;
  createdAt?: number;
  updatedAt?: number;
  running?: BotWorkerRow[];
  runningTotal?: number;
  finished?: BotWorkerRow[];
  finishedTotal?: number;
  failedTotal?: number;
  handedOver?: boolean;
  fromClosedChat?: boolean;
  workId?: string;
  dispatchId?: string;
  taskId?: string;
  workState?: 'running' | 'done' | 'failed';
}

export interface BotChatTree {
  botId?: string;
  chats: BotChatRow[];
  workspaceChats?: Record<string, string>;
}

export type BotHostKind = 'local' | 'cloud-sandbox' | 'cloud-local-target' | 'device-shared';

export type BotHostState =
  | 'active'
  | 'frozen'
  | 'retired'
  | 'switching'
  | 'confirming'
  | 'taken_over'
  | 'reconcile_pending';

export interface BotHostPlacement {
  botId: string;
  hostKind: BotHostKind;
  spaceId?: string | null;
  hostId?: string | null;
  targetInstanceId?: string | null;
  placementEpoch?: number;
  snapshotRevision?: number;
  hostState?: BotHostState | string | null;
  activeRawSessionId?: string | null;
  homeLogicalChatId?: string | null;
  currentRootDigest?: string | null;
}

export interface StaleLeaseEpochInfo {
  botId?: string;
  method: string;
  hostKind: BotHostKind;
  spaceId: string | null;
  authoritativeEpoch?: number;
  authoritativeHostKind?: BotHostKind;
  authoritativeSpaceId?: string | null;
  activeRawSessionId?: string | null;
  hostState?: BotHostState | string | null;
  message?: string;
}

export interface OutboundPendingReconcileInfo {
  botId?: string;
  method: string;
  hostKind: BotHostKind;
  spaceId: string | null;
  receiptId?: string;
  businessKey?: string;
  channel?: string;
  pendingCount?: number;
  message?: string;
}

export interface BotCloudProxyConfig {
  proxyBaseUrl: string | null;
  activeSpaceId: string | null;
  accountHubSpaceId?: string | null;
  activeTeamSpaceId?: string | null;
  accountKey?: string | null;
}

export interface BotRecord {
  id: string;
  name: string;
  avatar?: string | null;
  avatarColor?: string | null;
  description?: string | null;
  purpose?: string | null;
  muted?: boolean;
  projectId?: string | null;
  permissionMode?: string | null;
  writableDirs?: string[];
  paused?: boolean;
  disconnected?: boolean;
  hostName?: string | null;
  hostId?: string | null;
  activeHostKind?: BotHostKind | null;
  activeHostId?: string | null;
  spaceId?: string | null;
  shareSource?: 'live-peer' | string | null;
  originMachineId?: string | null;
  originDeviceId?: string | null;
  originHostName?: string | null;
  originPlatform?: string | null;
  placementEpoch?: number;
  snapshotRevision?: number;
  placement?: {
    leaseEpoch?: number;
    placementEpoch?: number;
    snapshotRevision?: number;
    activeHostKind?: BotHostKind | null;
    activeHostId?: string | null;
    hostState?: BotHostState | string | null;
    retired?: boolean;
    frozenOperationId?: string | null;
    currentRootDigest?: string | null;
  } | null;
  retired?: boolean;
  hostState?: BotHostState | string | null;
  activeRawSessionId?: string | null;
  homeLogicalChatId?: string | null;
  currentRootDigest?: string | null;
  pendingDraftCount?: number;
  pendingConflictCount?: number;
  pendingReconcileOutboundCount?: number;
  lastConfirmedCheckpointAtMs?: number | null;
  sidebarOrder?: number;
  createdAt?: number;
  updatedAt?: number;
  lastActiveAt?: number;
  agent?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  defaultWorkerAgent?: string | null;
  defaultWorkerModel?: string | null;
  defaultWorkerReasoningEffort?: string | null;
  homePath?: string | null;
  chatSessionId?: string | null;
  homeSessionId?: string | null;
  chatPaneKey?: string | null;
  activityLine?: string | BotActivityLineObject | null;
  dotState?: BotDotState | null;
  chatDotState?: BotDotState | null;
  status?: string | null;
  unread?: boolean;
  needsYouCount?: number;
  upNextCount?: number;
  usageLimit?: BotUsageLimitInfo | null;
  notifications?: BotNotifications;
  lookAroundEnabled?: boolean;
  lookAroundInterval?: string;
  kickoff?: BotKickoffState | null;
  waits?: BotWaitEntry[];
  workers?: { permission?: number; working?: number; failed?: number };
  links?: Array<{ paneKey: string; sessionId?: string; source: string; place?: string; title?: string; lastTurn?: string }>;
  rows?: Array<Record<string, unknown>>;
}

export interface BotGroupMember {
  botId: string;
  sessionId?: string;
  addedAt?: number;
}

export interface BotGroupThread {
  id: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  members?: BotGroupMember[];
  formerSessionIds?: string[];
}

export type BotGroupReplyMode =
  | { kind: 'all' }
  | { kind: 'mentions' }
  | { kind: 'bot'; botId: string }
  | { kind: 'coordinator'; coordinatorBotId?: string };

export interface BotGroupRecord {
  id: string;
  name: string;
  replyMode?: BotGroupReplyMode | 'bot' | 'all' | 'mentions' | 'coordinator';
  sidebarOrder?: number;
  createdAt?: number;
  updatedAt?: number;
  lastActiveAt?: number;
  lastMessageText?: string | null;
  lastMessageAuthor?: string | null;
  unread?: boolean;
  members: BotGroupMember[];
  formerSessionIds?: string[];
  threads?: BotGroupThread[];
  activeHostKind?: BotHostKind | null;
  spaceId?: string | null;
  shareSource?: 'live-peer' | string | null;
  originMachineId?: string | null;
  originDeviceId?: string | null;
  originHostName?: string | null;
  originPlatform?: string | null;
}

export interface BotItemRecord {
  id: string;
  botId: string;
  title: string;
  status: 'planned' | 'working' | 'review' | 'needs_you' | 'waiting' | 'parked' | 'done' | 'canceled';
  parkedReason?: string | null;
  parkedDeadline?: number | null;
  summary?: string;
  doneMeans?: string;
  links?: Array<{ label?: string; url: string }>;
  snoozedUntil?: number | null;
  stale?: boolean;
  openedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
  comments?: Array<{ id?: string; author: string; text: string; createdAt?: number }>;
}

export interface BotSuggestionRecord {
  id: string;
  botId: string;
  title: string;
  summary?: string;
  prompt?: string;
  createdAt?: number;
}

export interface BotActivitySnapshot {
  botId?: string;
  items?: BotItemRecord[];
  upcoming?: Array<{ id: string; name: string; nextRunAt?: number; kind?: string }>;
  upNext?: BotSuggestionRecord[];
  recent?: Array<{ id?: string; text: string; place?: string | null; at?: number; kind?: string }>;
  needsYou?: BotItemRecord[];
  liveCount?: number;
}

export interface BotModelOption {
  id: string;
  label: string;
  provider?: string;
  agent?: string;
  reasoningEfforts?: string[];
  default?: boolean;
}

export interface BotModelCatalog {
  default?: { provider: string; model: string } | null;
  groups?: Array<{
    id: string; name: string;
    models: Array<{ id: string; name: string; efforts?: Array<{ id: string }> }>;
  }>;
  models?: BotModelOption[];
}

// DSH advertises models per provider. The provider is part of the key: model names can overlap.
export function modelChoices(catalog: BotModelCatalog | BotModelOption[]): BotModelOption[] {
  if (Array.isArray(catalog)) return catalog;
  if (Array.isArray(catalog.models)) return catalog.models;
  return (catalog.groups ?? []).flatMap(group => group.models.map(model => ({
    id: group.id + '/' + model.id,
    label: (model.name || model.id) + ' · ' + (group.name || group.id),
    provider: group.id,
    reasoningEfforts: model.efforts?.map(effort => effort.id),
    default: group.id === catalog.default?.provider && model.id === catalog.default?.model,
  })));
}

export function modelRoute(option: BotModelOption, reasoningEffort?: string) {
  const slash = option.id.indexOf('/');
  const provider = option.provider || (slash > 0 ? option.id.slice(0, slash) : '');
  const model = provider && option.id.startsWith(provider + '/') ? option.id.slice(provider.length + 1) : option.id;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

export interface BotNeedsYouPayload {
  counts: Record<string, number>;
  at: number;
  staleInMs?: number | null;
}

export interface BotChangeScope {
  botIds?: string[];
  kinds?: string[];
  kindBots?: Record<string, string[]>;
  needsYou?: BotNeedsYouPayload;
  hostKind?: BotHostKind;
  spaceId?: string | null;
  placementEpoch?: number;
  snapshotRevision?: number;
  originMachineId?: string | null;
  offlineMachineId?: string | null;
  ts?: number;
}

export interface BotGlobalSettings {
  botsEnabled: boolean;
  skipNewHomeChatConfirm: boolean;
  hideBotCreatedWorkspaces: boolean;
  botSidebarView: BotSidebarView;
  sidebarBotsHeight: number | null;
  sidebarProjectsFirst: boolean;
  petBotId: string | null;
}

export interface BotListPayload extends Partial<BotGlobalSettings> {
  bots?: BotRecord[];
  groups?: BotGroupRecord[];
  chatsByBot?: Record<string, BotChatTree | BotChatRow[]>;
  models?: BotModelOption[] | BotModelCatalog;
  needsYou?: Record<string, number> | BotNeedsYouPayload;
  needsYouAt?: number;
  needsYouStaleInMs?: number | null;
}

export interface BotImportSource {
  id: string;
  source?: string;
  sourceKind?: string;
  name: string;
  description?: string;
  path: string;
  avatar?: string | null;
  avatarColor?: string | null;
  avatarDataUrl?: string | null;
  memoryCount?: number;
  skillCount?: number;
  imported?: boolean;
}

export interface BotSharePrepareResult {
  manifest: Record<string, unknown>;
  files?: Record<string, string>;
  soul?: string;
  avatarDataUrl?: string | null;
  packageJson?: string;
  redactedCount?: number;
  redactions?: number;
  warnings?: string[];
}

export interface BotItemAttachmentImage {
  name?: string;
  mimeType: string;
  dataUrl: string;
  bytes?: number;
}

export interface BotItemAttachmentFile {
  name: string;
  mimeType?: string;
  bytes?: number;
  path?: string;
  text?: string;
  textContent?: string;
  dataUrl?: string;
}

export interface BotItemOwnerCommentParams {
  botId: string;
  uid: string;
  text: string;
  requestId?: string;
  questionEventId?: number | string | null;
  answers?: number | string | null;
  decisions?: Array<{ picks: number[] }>;
  plain?: boolean;
  askedInConversation?: string | null;
  files?: BotItemAttachmentFile[];
  images?: BotItemAttachmentImage[];
}

export interface BotItemOwnerStatusParams {
  botId: string;
  uid?: string;
  uids?: string[];
  status: BotItemRecord['status'];
  reason?: string;
  note?: string;
}

export interface BotItemOwnerSnoozeItem {
  uid: string;
  othersLastEventId?: number;
}

export interface BotItemOwnerSnoozeParams {
  botId: string;
  uid?: string;
  uids?: string[];
  items?: BotItemOwnerSnoozeItem[];
  until?: number | null;
  preset?: string | null;
  clear?: boolean;
  othersLastEventId?: number;
}

export interface BotUpNextSeenParams {
  botId: string;
  id?: string;
  suggestionId?: string;
  ids?: string[];
}

export interface BotTakeOverParams {
  botId: string;
  cwd: string;
  title?: string;
  chat?: 'home' | 'new';
  prompt?: string | null;
}

export interface BotTakeOverResult {
  ok?: boolean;
  botId?: string;
  sessionId?: string;
  cwd?: string;
}

export interface BotGroupItemsParams {
  groupId: string;
  scope?: 'group' | 'all';
  botId?: string;
  onlyNeedsYou?: boolean;
  threadId?: string;
  openOnly?: boolean;
  closedOnly?: boolean;
  closedCursor?: string | null;
  limit?: number;
}

export interface BotGroupStopParams {
  groupId: string;
  threadId?: string;
  turnId?: string;
  botId?: string;
  sequence?: number;
}

export interface BotChatDeleteParams {
  botId: string;
  sessionId: string;
  chatId?: string;
}

export interface BotWorkStopParams {
  botId: string;
  workId: string;
  sessionId?: string;
}

export interface BotRpcOptions {
  signal?: AbortSignal;
  botId?: string;
  hostKind?: BotHostKind;
  spaceId?: string | null;
  placementEpoch?: number;
  snapshotRevision?: number;
}

export class BotRpcError extends Error {
  readonly code: string;
  readonly method: string;
  readonly details?: unknown;
  readonly status?: number;

  constructor(code: string, message: string, method: string, details?: unknown, status?: number) {
    super(message || code);
    this.name = 'BotRpcError';
    this.code = code;
    this.method = method;
    this.details = details;
    this.status = status;
  }
}

interface RpcEnvelope<T> {
  ok: boolean;
  result?: T;
  placementEpoch?: number;
  snapshotRevision?: number;
  error?: { code?: string; message?: string; details?: unknown; data?: unknown };
}

interface InflightEntry {
  controller: AbortController | null;
  botId: string;
  hostKey: string;
  spaceId: string | null;
  generation: number;
  spaceGeneration: number;
  aborted: boolean;
}

let cloudProxyConfig: BotCloudProxyConfig = {
  proxyBaseUrl: null,
  activeSpaceId: null,
  accountHubSpaceId: null,
  activeTeamSpaceId: null,
  accountKey: null,
};
let routingGeneration = 0;
const spaceRoutingGenerations = new Map<string, number>();
const botPlacements = new Map<string, BotHostPlacement>();
const inflightRequests = new Set<InflightEntry>();

function getSpaceRoutingGeneration(spaceId: string | null | undefined): number {
  if (!spaceId) return 0;
  return spaceRoutingGenerations.get(spaceId) ?? 0;
}

function bumpSpaceRoutingGeneration(spaceId: string): void {
  spaceRoutingGenerations.set(spaceId, (spaceRoutingGenerations.get(spaceId) ?? 0) + 1);
}
const epochDriftListeners = new Set<(info: {
  botId?: string;
  hostKind: BotHostKind;
  spaceId?: string | null;
  placementEpoch?: number;
  snapshotRevision?: number;
}) => void>();
const staleLeaseEpochListeners = new Set<(info: StaleLeaseEpochInfo) => void>();
const outboundPendingListeners = new Set<(info: OutboundPendingReconcileInfo) => void>();

function hostKeyOf(hostKind: BotHostKind, spaceId?: string | null): string {
  return hostKind === 'local' ? 'local' : `${hostKind}:${spaceId ?? ''}`;
}

function abortMatchingInflight(predicate: (entry: InflightEntry) => boolean, reason: string): void {
  for (const entry of [...inflightRequests]) {
    if (!predicate(entry)) continue;
    entry.aborted = true;
    inflightRequests.delete(entry);
    try {
      entry.controller?.abort(new BotRpcError('stale_host_request', reason, 'rpc'));
    } catch {
      // Ignore abort teardown errors.
    }
  }
}

export function onBotEpochDrift(
  listener: (info: {
    botId?: string;
    hostKind: BotHostKind;
    spaceId?: string | null;
    placementEpoch?: number;
    snapshotRevision?: number;
  }) => void,
): () => void {
  epochDriftListeners.add(listener);
  return () => {
    epochDriftListeners.delete(listener);
  };
}

function emitEpochDrift(info: {
  botId?: string;
  hostKind: BotHostKind;
  spaceId?: string | null;
  placementEpoch?: number;
  snapshotRevision?: number;
}): void {
  for (const listener of [...epochDriftListeners]) {
    try {
      listener(info);
    } catch {
      // Listener isolation.
    }
  }
}

export function onStaleLeaseEpoch(listener: (info: StaleLeaseEpochInfo) => void): () => void {
  staleLeaseEpochListeners.add(listener);
  return () => {
    staleLeaseEpochListeners.delete(listener);
  };
}

function emitStaleLeaseEpoch(info: StaleLeaseEpochInfo): void {
  for (const listener of [...staleLeaseEpochListeners]) {
    try {
      listener(info);
    } catch {
      // Listener isolation.
    }
  }
}

export function onOutboundPendingReconcile(listener: (info: OutboundPendingReconcileInfo) => void): () => void {
  outboundPendingListeners.add(listener);
  return () => {
    outboundPendingListeners.delete(listener);
  };
}

function emitOutboundPendingReconcile(info: OutboundPendingReconcileInfo): void {
  for (const listener of [...outboundPendingListeners]) {
    try {
      listener(info);
    } catch {
      // Listener isolation.
    }
  }
}

function parseOptionalHostKind(value: unknown): BotHostKind | undefined {
  if (
    value === 'local'
    || value === 'cloud-sandbox'
    || value === 'cloud-local-target'
    || value === 'device-shared'
  ) {
    return value;
  }
  return undefined;
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function getBotRoutingGeneration(): number {
  return routingGeneration;
}

export function getBotCloudProxyConfig(): BotCloudProxyConfig {
  return { ...cloudProxyConfig };
}

export function setBotCloudProxyConfig(next: BotCloudProxyConfig): boolean {
  const normalizedUrl = typeof next.proxyBaseUrl === 'string' && next.proxyBaseUrl.trim()
    ? next.proxyBaseUrl.trim().replace(/\/+$/, '')
    : null;
  const normalizedSpace = typeof next.activeSpaceId === 'string' && next.activeSpaceId.trim()
    ? next.activeSpaceId.trim()
    : null;
  const normalizedHub = typeof next.accountHubSpaceId === 'string' && next.accountHubSpaceId.trim()
    ? next.accountHubSpaceId.trim()
    : null;
  const normalizedTeam = next.activeTeamSpaceId !== undefined
    ? (typeof next.activeTeamSpaceId === 'string' && next.activeTeamSpaceId.trim()
      ? next.activeTeamSpaceId.trim()
      : null)
    : (normalizedSpace && normalizedSpace !== normalizedHub ? normalizedSpace : null);
  const normalizedAccount = typeof next.accountKey === 'string' && next.accountKey.trim()
    ? next.accountKey.trim()
    : null;
  const changed = normalizedUrl !== cloudProxyConfig.proxyBaseUrl
    || normalizedSpace !== cloudProxyConfig.activeSpaceId
    || normalizedHub !== (cloudProxyConfig.accountHubSpaceId ?? null)
    || normalizedTeam !== (cloudProxyConfig.activeTeamSpaceId ?? null)
    || normalizedAccount !== cloudProxyConfig.accountKey;
  if (!changed) {
    return false;
  }
  const prevMounted = new Set(getMountedCloudSpaces(cloudProxyConfig));
  const accountOrUrlChanged = normalizedAccount !== cloudProxyConfig.accountKey
    || normalizedUrl !== cloudProxyConfig.proxyBaseUrl;
  cloudProxyConfig = {
    proxyBaseUrl: normalizedUrl,
    activeSpaceId: normalizedSpace,
    accountHubSpaceId: normalizedHub,
    activeTeamSpaceId: normalizedTeam,
    accountKey: normalizedAccount,
  };
  const nextMounted = new Set(getMountedCloudSpaces(cloudProxyConfig));

  if (accountOrUrlChanged) {
    routingGeneration += 1;
    spaceRoutingGenerations.clear();
    botPlacements.clear();
    abortMatchingInflight(() => true, 'Cloud account or proxy routing changed');
    return true;
  }

  const removedSpaces = [...prevMounted].filter((spaceId) => !nextMounted.has(spaceId));
  if (removedSpaces.length > 0) {
    const removedSet = new Set(removedSpaces);
    for (const spaceId of removedSpaces) {
      bumpSpaceRoutingGeneration(spaceId);
    }
    for (const [botId, placement] of [...botPlacements.entries()]) {
      if (placement.hostKind !== 'local' && (!placement.spaceId || !nextMounted.has(placement.spaceId))) {
        botPlacements.delete(botId);
      }
    }
    abortMatchingInflight(
      (entry) => entry.spaceId !== null && removedSet.has(entry.spaceId),
      'Cloud team space unmounted',
    );
  }
  return true;
}

function normalizePositiveEpoch(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : undefined;
}

export function setBotHostPlacement(botId: string, placement: BotHostPlacement | null): void {
  const cleanId = String(botId || '').trim();
  if (!cleanId) return;
  if (!placement) {
    const prev = botPlacements.get(cleanId);
    botPlacements.delete(cleanId);
    if (prev) {
      abortMatchingInflight((entry) => entry.botId === cleanId, `Placement cleared for ${cleanId}`);
    }
    return;
  }
  const prev = botPlacements.get(cleanId);
  const prevEpoch = normalizePositiveEpoch(prev?.placementEpoch);
  const incomingEpoch = normalizePositiveEpoch(placement.placementEpoch);
  const sameHost = Boolean(
    prev
    && prev.hostKind === placement.hostKind
    && (prev.spaceId ?? null) === (placement.spaceId ?? null),
  );
  if (prevEpoch !== undefined && incomingEpoch !== undefined && incomingEpoch < prevEpoch) {
    return;
  }
  const nextEpoch = incomingEpoch ?? (sameHost ? prevEpoch : undefined);
  const normalized: BotHostPlacement = {
    ...placement,
    botId: cleanId,
    ...(nextEpoch !== undefined ? { placementEpoch: nextEpoch } : { placementEpoch: undefined }),
    snapshotRevision: typeof placement.snapshotRevision === 'number' && Number.isFinite(placement.snapshotRevision)
      ? Math.max(0, Math.floor(placement.snapshotRevision))
      : prev?.snapshotRevision,
  };
  const epochChanged = prevEpoch !== undefined && nextEpoch !== undefined && prevEpoch !== nextEpoch;
  const hostChanged = Boolean(
    prev
    && (prev.hostKind !== normalized.hostKind
      || (prev.spaceId ?? null) !== (normalized.spaceId ?? null)
      || epochChanged),
  );
  botPlacements.set(cleanId, normalized);
  if (hostChanged) {
    abortMatchingInflight((entry) => entry.botId === cleanId, `Placement transitioned for ${cleanId}`);
  }
}

export function setBotHostPlacements(placements: readonly BotHostPlacement[]): void {
  for (const item of placements) {
    if (item?.botId) {
      setBotHostPlacement(item.botId, item);
    }
  }
}

export function getBotHostPlacement(botId: string): BotHostPlacement | null {
  return botPlacements.get(String(botId || '').trim()) ?? null;
}

export function listBotHostPlacements(): BotHostPlacement[] {
  return [...botPlacements.values()];
}

export function clearBotHostPlacements(): void {
  botPlacements.clear();
  routingGeneration += 1;
  abortMatchingInflight(() => true, 'Cleared bot host placements');
}

export function getBotsApiBase(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const custom = (window as unknown as { __DSH_BOTS_API_BASE__?: string }).__DSH_BOTS_API_BASE__;
  return typeof custom === 'string' ? custom.replace(/\/+$/, '') : '';
}

export function resolveBotApiBase(opts: {
  botId?: string;
  entityId?: string;
  params?: Record<string, unknown>;
  hostKind?: BotHostKind;
  spaceId?: string | null;
} = {}): {
  apiBase: string;
  hostKind: BotHostKind;
  spaceId: string | null;
  placement: BotHostPlacement | null;
  isCloud: boolean;
} {
  const cleanBotId = typeof opts.botId === 'string' ? opts.botId.trim() : '';
  const placement = cleanBotId ? getBotHostPlacement(cleanBotId) : null;
  const peerMatch = parsePeerEntityId(cleanBotId)
    ?? parsePeerEntityId(opts.entityId)
    ?? findPeerEntityInParams(opts.params, { botId: cleanBotId })?.parsed
    ?? null;
  const resolvedHostKind: BotHostKind = opts.hostKind
    ?? placement?.hostKind
    ?? (peerMatch ? 'device-shared' : 'local');
  const resolvedSpaceId = resolvedHostKind === 'device-shared'
    ? ((opts.spaceId
      ?? placement?.spaceId
      ?? cloudProxyConfig.accountHubSpaceId
      ?? cloudProxyConfig.activeSpaceId
      ?? null) || null)
    : ((opts.spaceId
      ?? placement?.spaceId
      ?? cloudProxyConfig.activeTeamSpaceId
      ?? cloudProxyConfig.activeSpaceId
      ?? cloudProxyConfig.accountHubSpaceId
      ?? null) || null);
  if (resolvedHostKind !== 'local' && resolvedSpaceId && cloudProxyConfig.proxyBaseUrl) {
    const encodedSpace = encodeURIComponent(resolvedSpaceId);
    return {
      apiBase: `${cloudProxyConfig.proxyBaseUrl}/${encodedSpace}/spaces/${encodedSpace}`,
      hostKind: resolvedHostKind,
      spaceId: resolvedSpaceId,
      placement,
      isCloud: true,
    };
  }
  return {
    apiBase: getBotsApiBase(),
    hostKind: 'local',
    spaceId: null,
    placement,
    isCloud: false,
  };
}

function readNumericHeader(headers: Headers | undefined, name: string): number | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const raw = headers.get(name);
  if (raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function inferBotIdFromParams(params: Record<string, unknown>, options: BotRpcOptions): string {
  if (typeof options.botId === 'string' && options.botId.trim()) return options.botId.trim();
  if (typeof params?.botId === 'string' && params.botId.trim()) return params.botId.trim();
  return '';
}

const CLOUD_WIRE_SESSION_PREFIX_RE = /^cloud:[^:]+:(.+)$/;
const CLOUD_WIRE_SESSION_KEYS = ['sessionId', 'chatId', 'fromSessionId', 'toSessionId'] as const;
const CLOUD_WIRE_SESSION_LIST_KEYS = ['sessionIds', 'chatIds', 'openTabSessionIds'] as const;

function stripCloudWireSessionId(value: string): string {
  const match = CLOUD_WIRE_SESSION_PREFIX_RE.exec(value);
  return match ? match[1] : value;
}

function sanitizeCloudWireParams(params: Record<string, unknown>): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (const key of CLOUD_WIRE_SESSION_KEYS) {
    const raw = params[key];
    if (typeof raw === 'string' && CLOUD_WIRE_SESSION_PREFIX_RE.test(raw)) {
      if (!next) next = { ...params };
      next[key] = stripCloudWireSessionId(raw);
    }
  }
  for (const key of CLOUD_WIRE_SESSION_LIST_KEYS) {
    const raw = params[key];
    if (Array.isArray(raw) && raw.some((item) => typeof item === 'string' && CLOUD_WIRE_SESSION_PREFIX_RE.test(item))) {
      if (!next) next = { ...params };
      next[key] = raw.map((item) => (typeof item === 'string' ? stripCloudWireSessionId(item) : item));
    }
  }
  return next ?? params;
}

export async function callBotRpc<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  options: BotRpcOptions = {},
): Promise<T> {
  const targetBotId = inferBotIdFromParams(params, options);
  const route = resolveBotApiBase({
    botId: targetBotId,
    params,
    hostKind: options.hostKind,
    spaceId: options.spaceId,
  });
  const startGen = routingGeneration;
  const startSpaceGen = route.isCloud && route.spaceId ? getSpaceRoutingGeneration(route.spaceId) : 0;
  const startHostKey = hostKeyOf(route.hostKind, route.spaceId);
  const expectedEpoch = normalizePositiveEpoch(options.placementEpoch ?? route.placement?.placementEpoch);
  const expectedRev = options.snapshotRevision ?? route.placement?.snapshotRevision;

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const entry: InflightEntry = {
    controller,
    botId: targetBotId,
    hostKey: startHostKey,
    spaceId: route.isCloud ? route.spaceId : null,
    generation: startGen,
    spaceGeneration: startSpaceGen,
    aborted: false,
  };
  inflightRequests.add(entry);

  const onExternalAbort = () => {
    entry.aborted = true;
    controller?.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      inflightRequests.delete(entry);
      throw new BotRpcError('aborted', 'Request aborted', method);
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (typeof expectedEpoch === 'number' && expectedEpoch >= 1) {
    headers['x-wisle-placement-epoch'] = String(expectedEpoch);
  }
  if (typeof expectedRev === 'number' && Number.isFinite(expectedRev)) {
    headers['x-wisle-snapshot-revision'] = String(expectedRev);
  }

  const wireParams = route.isCloud ? sanitizeCloudWireParams(params) : params;
  const url = `${route.apiBase}/dsh-bots/rpc`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      credentials: route.isCloud ? 'omit' : 'include',
      headers,
      body: JSON.stringify({ method, params: wireParams }),
      signal: controller ? controller.signal : options.signal,
    });
  } finally {
    inflightRequests.delete(entry);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  // Drop late responses if account/space switched or this bot moved to another host/epoch in flight.
  const spaceStale = route.isCloud && route.spaceId
    ? getSpaceRoutingGeneration(route.spaceId) !== startSpaceGen
    : false;
  if (entry.aborted || routingGeneration !== startGen || spaceStale) {
    throw new BotRpcError('stale_host_response', 'Discarded stale response after host/account switch', method);
  }
  if (targetBotId) {
    const latestPlacement = getBotHostPlacement(targetBotId);
    if (latestPlacement) {
      const latestKey = hostKeyOf(latestPlacement.hostKind, latestPlacement.spaceId);
      const latestEpoch = normalizePositiveEpoch(latestPlacement.placementEpoch);
      if (
        latestKey !== startHostKey
        || (typeof expectedEpoch === 'number' && typeof latestEpoch === 'number' && latestEpoch > expectedEpoch)
      ) {
        throw new BotRpcError('stale_host_response', `Discarded stale response for ${targetBotId}`, method);
      }
    }
  }

  let payload: RpcEnvelope<T> | null = null;
  try {
    payload = (await response.json()) as RpcEnvelope<T>;
  } catch (parseErr) {
    if (!response.ok) {
      throw new BotRpcError(`http_${response.status}`, response.statusText || 'RPC request failed', method, parseErr);
    }
    throw new BotRpcError('invalid_json', 'Malformed JSON response from bots RPC', method, parseErr);
  }

  const respEpoch = normalizePositiveEpoch(
    readNumericHeader(response.headers, 'x-wisle-placement-epoch')
    ?? (typeof payload?.placementEpoch === 'number' ? payload.placementEpoch : undefined),
  );
  const respRev = readNumericHeader(response.headers, 'x-wisle-snapshot-revision')
    ?? (typeof payload?.snapshotRevision === 'number' ? payload.snapshotRevision : undefined);

  if (
    targetBotId
    && respEpoch !== undefined
    && expectedEpoch === undefined
    && route.placement
  ) {
    setBotHostPlacement(targetBotId, {
      ...route.placement,
      placementEpoch: respEpoch,
      ...(respRev !== undefined ? { snapshotRevision: respRev } : {}),
    });
  }

  if (
    (typeof respEpoch === 'number' && typeof expectedEpoch === 'number' && respEpoch > expectedEpoch)
    || (typeof respRev === 'number' && typeof expectedRev === 'number' && respRev > expectedRev)
  ) {
    emitEpochDrift({
      botId: targetBotId || undefined,
      hostKind: route.hostKind,
      spaceId: route.spaceId,
      placementEpoch: respEpoch,
      snapshotRevision: respRev,
    });
  }

  if (!response.ok || !payload || payload.ok !== true) {
    const rawPayload = (payload && typeof payload === 'object' ? payload : null) as Record<string, unknown> | null;
    const errObj = payload?.error;
    const code = String(
      errObj?.code
      ?? rawPayload?.errorCode
      ?? rawPayload?.code
      ?? `http_${response.status}`,
    );
    const message = String(errObj?.message ?? rawPayload?.message ?? response.statusText ?? 'RPC failed');
    const detailSource = (errObj?.details && typeof errObj.details === 'object'
      ? errObj.details
      : errObj?.data && typeof errObj.data === 'object'
        ? errObj.data
        : rawPayload) as Record<string, unknown> | undefined;
    const placementDetail = (detailSource?.placement && typeof detailSource.placement === 'object'
      ? detailSource.placement
      : undefined) as Record<string, unknown> | undefined;

    if (code === 'STALE_LEASE_EPOCH') {
      const authoritativeEpoch = parseOptionalNumber(
        detailSource?.authoritativeEpoch
        ?? detailSource?.currentEpoch
        ?? detailSource?.leaseEpoch
        ?? detailSource?.placementEpoch
        ?? placementDetail?.leaseEpoch
        ?? placementDetail?.placementEpoch
        ?? respEpoch,
      );
      const authoritativeHostKind = parseOptionalHostKind(
        detailSource?.activeHostKind
        ?? detailSource?.authoritativeHostKind
        ?? detailSource?.hostKind
        ?? placementDetail?.activeHostKind
        ?? placementDetail?.hostKind,
      );
      const rawSpace = detailSource?.spaceId ?? detailSource?.authoritativeSpaceId ?? placementDetail?.spaceId;
      const authoritativeSpaceId = authoritativeHostKind === 'local'
        ? null
        : (typeof rawSpace === 'string' && rawSpace.trim()
          ? rawSpace.trim()
          : (route.spaceId
            ?? (authoritativeHostKind === 'device-shared' ? cloudProxyConfig.accountHubSpaceId : null)
            ?? cloudProxyConfig.activeSpaceId
            ?? cloudProxyConfig.accountHubSpaceId
            ?? null));
      const activeRawSessionId = typeof detailSource?.activeRawSessionId === 'string' && detailSource.activeRawSessionId.trim()
        ? detailSource.activeRawSessionId.trim()
        : null;
      const rawHostState = detailSource?.hostState ?? placementDetail?.hostState;
      const hostState = typeof rawHostState === 'string' && rawHostState.trim()
        ? rawHostState.trim()
        : undefined;

      if (targetBotId) {
        if (authoritativeHostKind && typeof authoritativeEpoch === 'number') {
          setBotHostPlacement(targetBotId, {
            botId: targetBotId,
            hostKind: authoritativeHostKind,
            spaceId: authoritativeSpaceId,
            placementEpoch: authoritativeEpoch,
            snapshotRevision: respRev,
            hostState: hostState ?? null,
            activeRawSessionId,
          });
        } else {
          abortMatchingInflight(
            (req) => req.botId === targetBotId && req.hostKey === startHostKey,
            `Stale lease epoch for ${targetBotId}`,
          );
        }
      } else {
        abortMatchingInflight(
          (req) => req.hostKey === startHostKey,
          'Stale lease epoch on host',
        );
      }

      emitStaleLeaseEpoch({
        botId: targetBotId || undefined,
        method,
        hostKind: route.hostKind,
        spaceId: route.spaceId,
        authoritativeEpoch,
        authoritativeHostKind,
        authoritativeSpaceId,
        activeRawSessionId,
        hostState,
        message,
      });
    } else if (code === 'OUTBOUND_PENDING_RECONCILE') {
      emitOutboundPendingReconcile({
        botId: targetBotId || (typeof detailSource?.botId === 'string' ? detailSource.botId : undefined),
        method,
        hostKind: route.hostKind,
        spaceId: route.spaceId,
        receiptId: typeof detailSource?.receiptId === 'string' ? detailSource.receiptId : undefined,
        businessKey: typeof detailSource?.businessKey === 'string' ? detailSource.businessKey : undefined,
        channel: typeof detailSource?.channel === 'string' ? detailSource.channel : undefined,
        pendingCount: parseOptionalNumber(detailSource?.pendingCount ?? detailSource?.pendingReconcileOutboundCount),
        message,
      });
    }

    throw new BotRpcError(code, message, method, errObj?.details ?? errObj?.data ?? detailSource, response.status);
  }
  return payload.result as T;
}

export interface BotEventsHostTarget {
  hostKind: BotHostKind;
  spaceId?: string | null;
}

export interface BotEventsHandlers {
  onChanged: (scope: BotChangeScope) => void;
  onReady?: (meta?: { hostKind: BotHostKind; spaceId: string | null }) => void;
  onReconnect?: (meta?: { hostKind: BotHostKind; spaceId: string | null }) => void;
  onEpochDrift?: (info: {
    hostKind: BotHostKind;
    spaceId: string | null;
    placementEpoch?: number;
    snapshotRevision?: number;
  }) => void;
  onError?: (error: unknown) => void;
}

const SSE_MIN_DELAY_MS = 1000;
const SSE_MAX_DELAY_MS = 30_000;

function parseEventData(raw: string, hostKind: BotHostKind, spaceId: string | null): BotChangeScope {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const scope = readBotChangeScope(parsed) as BotChangeScope | undefined;
    const ts = typeof parsed.ts === 'number' ? parsed.ts : Date.now();
    const placementEpoch = typeof parsed.placementEpoch === 'number' ? parsed.placementEpoch : undefined;
    const snapshotRevision = typeof parsed.snapshotRevision === 'number' ? parsed.snapshotRevision : undefined;
    const originMachineId = typeof parsed.originMachineId === 'string' && parsed.originMachineId.trim()
      ? parsed.originMachineId.trim()
      : undefined;
    const offlineMachineId = typeof parsed.offlineMachineId === 'string' && parsed.offlineMachineId.trim()
      ? parsed.offlineMachineId.trim()
      : undefined;
    return {
      ...(scope ?? {}),
      hostKind,
      spaceId,
      ...(placementEpoch !== undefined ? { placementEpoch } : {}),
      ...(snapshotRevision !== undefined ? { snapshotRevision } : {}),
      ...(originMachineId !== undefined ? { originMachineId } : {}),
      ...(offlineMachineId !== undefined ? { offlineMachineId } : {}),
      ts,
    };
  } catch (err) {
    console.warn('[dsh-bots] Failed to parse SSE bots:changed payload', err);
    return { hostKind, spaceId, ts: Date.now() };
  }
}

function subscribeSingleHostBotEvents(
  target: BotEventsHostTarget,
  handlers: BotEventsHandlers,
): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {
      // No-op in non-browser contexts.
    };
  }

  const route = resolveBotApiBase({ hostKind: target.hostKind, spaceId: target.spaceId });
  const expectedHostKey = hostKeyOf(route.hostKind, route.spaceId);
  const startGen = routingGeneration;
  const startSpaceGen = route.isCloud && route.spaceId ? getSpaceRoutingGeneration(route.spaceId) : 0;

  let source: EventSource | null = null;
  let retryTimer: number | null = null;
  let retryDelay = SSE_MIN_DELAY_MS;
  let hasConnectedOnce = false;
  let closed = false;
  let lastSeenEpoch: number | null = null;
  let lastSeenRevision: number | null = null;

  const clearRetry = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const closeSource = () => {
    if (source) {
      source.close();
      source = null;
    }
  };

  const isStaleGeneration = () => closed || (
    route.isCloud && (
      routingGeneration !== startGen
      || (route.spaceId ? getSpaceRoutingGeneration(route.spaceId) !== startSpaceGen : false)
    )
  );

  const scheduleReconnect = () => {
    if (isStaleGeneration() || retryTimer !== null) {
      return;
    }
    const delay = retryDelay;
    retryDelay = Math.min(SSE_MAX_DELAY_MS, Math.round(retryDelay * 1.8));
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const checkDrift = (scope: BotChangeScope) => {
    let drifted = false;
    if (typeof scope.placementEpoch === 'number') {
      if (lastSeenEpoch !== null && scope.placementEpoch !== lastSeenEpoch) {
        drifted = true;
      }
      lastSeenEpoch = scope.placementEpoch;
    }
    if (typeof scope.snapshotRevision === 'number') {
      if (lastSeenRevision !== null && scope.snapshotRevision > lastSeenRevision + 1) {
        drifted = true;
      }
      lastSeenRevision = scope.snapshotRevision;
    }
    if (drifted) {
      handlers.onEpochDrift?.({
        hostKind: route.hostKind,
        spaceId: route.spaceId,
        placementEpoch: scope.placementEpoch,
        snapshotRevision: scope.snapshotRevision,
      });
    }
  };

  const connect = () => {
    if (isStaleGeneration()) {
      return;
    }
    closeSource();
    const url = `${route.apiBase}/dsh-bots/events`;
    const es = new EventSource(url, { withCredentials: !route.isCloud });
    source = es;

    const handleReady = (event?: Event) => {
      if (isStaleGeneration() || source !== es) return;
      const reconnected = hasConnectedOnce;
      hasConnectedOnce = true;
      retryDelay = SSE_MIN_DELAY_MS;
      const msg = event as MessageEvent<string> | undefined;
      if (msg && typeof msg.data === 'string' && msg.data.trim()) {
        checkDrift(parseEventData(msg.data, route.hostKind, route.spaceId));
      }
      handlers.onReady?.({ hostKind: route.hostKind, spaceId: route.spaceId });
      if (reconnected) {
        handlers.onReconnect?.({ hostKind: route.hostKind, spaceId: route.spaceId });
      }
    };

    const handleChangeEvent = (event: Event) => {
      if (isStaleGeneration() || source !== es) return;
      const msg = event as MessageEvent<string>;
      const scope = parseEventData(msg.data, route.hostKind, route.spaceId);
      checkDrift(scope);
      handlers.onChanged(scope);
    };

    es.addEventListener('ready', handleReady);
    es.addEventListener('open', () => {
      if (isStaleGeneration() || source !== es) return;
      retryDelay = SSE_MIN_DELAY_MS;
    });
    es.addEventListener('bots:changed', handleChangeEvent);
    es.addEventListener('placement:changed', handleChangeEvent);
    es.onerror = (err) => {
      if (source !== es) return;
      handlers.onError?.(err);
      closeSource();
      if (!isStaleGeneration()) {
        scheduleReconnect();
      }
    };
  };

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && !source && !isStaleGeneration()) {
      clearRetry();
      retryDelay = SSE_MIN_DELAY_MS;
      connect();
    }
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibility);
  }
  connect();

  return () => {
    closed = true;
    clearRetry();
    closeSource();
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
    abortMatchingInflight(
      (entry) => route.isCloud && (entry.hostKey === expectedHostKey || (route.spaceId !== null && entry.spaceId === route.spaceId)),
      'SSE host unsubscribed',
    );
  };
}

export function subscribeBotEvents(
  handlers: BotEventsHandlers,
  options?: { hosts?: readonly BotEventsHostTarget[] },
): () => void {
  const hostList = options?.hosts && options.hosts.length > 0
    ? options.hosts
    : [{ hostKind: 'local' as BotHostKind, spaceId: null }];
  const seen = new Set<string>();
  const disposers: Array<() => void> = [];
  for (const host of hostList) {
    const key = hostKeyOf(host.hostKind, host.spaceId);
    if (seen.has(key)) continue;
    seen.add(key);
    disposers.push(subscribeSingleHostBotEvents(host, handlers));
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      dispose();
    }
  };
}

// ---- Mascot SVG/WebP asset URLs and upload avatar cache ----

export type MascotAssetKind = 'svg' | 'webp' | 'rim';

export function mascotAssetUrl(mascotId: string, kind: MascotAssetKind = 'svg'): string {
  const base = `${getBotsApiBase()}/dsh-bots/assets/mascots`;
  if (kind === 'webp') {
    return `${base}/${mascotId}.webp`;
  }
  if (kind === 'rim') {
    return `${base}/${mascotId}-rim.webp`;
  }
  return `${base}/${mascotId}.svg`;
}

const rawSvgCache = new Map<string, Promise<string | null>>();
const tintedDataUrlCache = new Map<string, string>();
const uploadAvatarCache = new Map<string, Promise<string | null>>();

const MAX_TINTED_CACHE = 240;

export function loadMascotSvgText(mascotId: string): Promise<string | null> {
  const existing = rawSvgCache.get(mascotId);
  if (existing) {
    return existing;
  }
  const task = fetch(mascotAssetUrl(mascotId, 'svg'), { credentials: 'include' })
    .then((res) => (res.ok ? res.text() : null))
    .catch((err) => {
      console.warn(`[dsh-bots] Failed to load mascot SVG ${mascotId}`, err);
      rawSvgCache.delete(mascotId);
      return null;
    });
  rawSvgCache.set(mascotId, task);
  return task;
}

export async function getTintedMascotDataUrl(
  mascotId: string,
  color?: string | null,
): Promise<string | null> {
  const resolved = normalizeBotAvatarColor(color) ?? DEFAULT_BOT_AVATAR_COLOR;
  if (resolved === DEFAULT_BOT_AVATAR_COLOR) {
    return mascotAssetUrl(mascotId, 'svg');
  }
  const key = `${mascotId}|${resolved}`;
  const cached = tintedDataUrlCache.get(key);
  if (cached) {
    return cached;
  }
  const svgText = await loadMascotSvgText(mascotId);
  if (!svgText) {
    return null;
  }
  const tinted = tintMascotSvg(svgText, resolved);
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(tinted)}`;
  if (tintedDataUrlCache.size >= MAX_TINTED_CACHE) {
    const oldest = tintedDataUrlCache.keys().next().value;
    if (oldest !== undefined) {
      tintedDataUrlCache.delete(oldest);
    }
  }
  tintedDataUrlCache.set(key, dataUrl);
  return dataUrl;
}

export function readUploadedAvatarDataUrl(
  botId: string,
  version: string,
): Promise<string | null> {
  const key = `${botId}|${version}`;
  const existing = uploadAvatarCache.get(key);
  if (existing) {
    return existing;
  }
  const task = callBotRpc<{ dataUrl?: string | null }>(RPC_METHODS.AVATAR_READ, { botId, version })
    .then((res) => (typeof res?.dataUrl === 'string' && res.dataUrl ? res.dataUrl : null))
    .catch((err) => {
      console.warn(`[dsh-bots] Failed to read uploaded avatar for ${botId}`, err);
      uploadAvatarCache.delete(key);
      return null;
    });
  uploadAvatarCache.set(key, task);
  return task;
}

export function invalidateUploadedAvatarCache(botId: string): void {
  const prefix = `${botId}|`;
  for (const key of uploadAvatarCache.keys()) {
    if (key.startsWith(prefix)) {
      uploadAvatarCache.delete(key);
    }
  }
}

// ---- Wave 1+ Typed RPC Contracts & Defensive Helpers ----

export interface BotPromptToolInfo {
  name: string;
  effect?: string;
  source?: string;
}

export interface BotPromptSnapshotSummary {
  index?: number;
  id?: string;
  at?: number;
  timestamp?: number;
  model?: string | null;
  provider?: string | null;
  tokenEstimate?: number;
  systemChars?: number;
  toolsCount?: number;
  tools?: Array<string | BotPromptToolInfo>;
  skills?: string[];
  linkedSkills?: string[];
  hasCrewMd?: boolean;
  hasPlanMd?: boolean;
  promptPreview?: string;
  systemPrompt?: string;
}

export interface BotPromptInspectResult {
  botId?: string;
  latest?: BotPromptSnapshotSummary | null;
  snapshots?: BotPromptSnapshotSummary[];
  tools?: Array<string | BotPromptToolInfo>;
  linkedSkills?: string[];
  systemPrompt?: string;
  updatedAt?: number;
}

export interface BotPromptDiffResult {
  fromIndex?: number;
  toIndex?: number;
  fromAt?: number;
  toAt?: number;
  addedLines?: string[];
  removedLines?: string[];
  addedTools?: string[];
  removedTools?: string[];
  diffText?: string;
  changed?: boolean;
}

export interface BotBudgetConfig {
  botId?: string;
  dailyLimitUsd?: number | null;
  dailyLimitTokens?: number | null;
  offPeakOnly?: boolean;
  pauseOnExceed?: boolean;
  alertThresholdPct?: number;
  updatedAt?: number;
}

export interface BotBudgetUsageSummary {
  botId?: string;
  dayUtc?: string;
  costUsd?: number;
  costKnown?: boolean;
  unknownCostEvents?: number;
  peakCostUsd?: number;
  offPeakCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  cacheHitRate?: number;
  isOffPeak?: boolean;
  nextPeakSwitchMs?: number | null;
  exceeded?: boolean;
  budget?: BotBudgetConfig | null;
}

export interface BotCrewAdoption {
  sessionId: string;
  botId: string;
  workspaceId?: string | null;
  cwd?: string | null;
  title?: string | null;
  role?: string;
  shareRules?: boolean;
  membershipEpoch?: number;
  status?: 'active' | 'released';
  adoptedAt?: number;
  releasedAt?: number | null;
}

export interface BotDecisionRow {
  ts?: string;
  actor?: string;
  phase?: string;
  decision?: string;
  evidence?: string;
  notes?: string;
}

export interface BotDecisionTsvResult {
  path?: string;
  header?: string[];
  rows: BotDecisionRow[];
}

export interface BotToolProblem {
  server?: string;
  name?: string;
  code?: string;
  severity?: 'error' | 'warn';
  message: string;
  at?: number;
}

export interface BotMemorySearchHit {
  entryId?: string;
  scope?: 'bot' | 'team' | 'project';
  scopeId?: string;
  sourceFile?: string;
  factDate?: string | null;
  body: string;
  score?: number;
}

export interface BotSkillRecordDraftResult {
  ok?: boolean;
  reason?: string;
  message?: string;
  name?: string;
  description?: string;
  skillMd?: string;
  markdown?: string;
  framesCaptured?: number;
  redactedCount?: number;
}

export interface PetVoiceState {
  ok?: boolean;
  available?: boolean;
  enabled?: boolean;
  state?: 'idle' | 'listening' | 'thinking' | 'speaking' | 'unavailable';
  reason?: string;
  message?: string;
}

export async function inspectBotPrompt(botId: string): Promise<BotPromptInspectResult | null> {
  const res = await callBotRpc<BotPromptInspectResult | null>(RPC_METHODS.PROMPT_INSPECT, { botId });
  if (!res || typeof res !== 'object') return null;
  return {
    ...res,
    snapshots: Array.isArray(res.snapshots) ? res.snapshots : [],
    tools: Array.isArray(res.tools) ? res.tools : [],
    linkedSkills: Array.isArray(res.linkedSkills) ? res.linkedSkills : [],
  };
}

export async function diffBotPrompt(
  botId: string,
  fromIdx?: number,
  toIdx?: number,
): Promise<BotPromptDiffResult | null> {
  const res = await callBotRpc<BotPromptDiffResult | null>(RPC_METHODS.PROMPT_DIFF, {
    botId,
    ...(fromIdx !== undefined ? { fromIdx } : {}),
    ...(toIdx !== undefined ? { toIdx } : {}),
  });
  if (!res || typeof res !== 'object') return null;
  return {
    ...res,
    addedLines: Array.isArray(res.addedLines) ? res.addedLines : [],
    removedLines: Array.isArray(res.removedLines) ? res.removedLines : [],
    addedTools: Array.isArray(res.addedTools) ? res.addedTools : [],
    removedTools: Array.isArray(res.removedTools) ? res.removedTools : [],
  };
}

export async function getBotBudget(botId: string): Promise<BotBudgetConfig | null> {
  const res = await callBotRpc<BotBudgetConfig | { budget?: BotBudgetConfig | null } | null>(
    RPC_METHODS.BUDGET_GET,
    { botId },
  );
  if (!res || typeof res !== 'object') return null;
  if ('budget' in res) return res.budget ?? null;
  return res as BotBudgetConfig;
}

export async function setBotBudget(
  botId: string,
  patch: Partial<BotBudgetConfig>,
): Promise<BotBudgetConfig | null> {
  const res = await callBotRpc<BotBudgetConfig | { budget?: BotBudgetConfig | null } | null>(
    RPC_METHODS.BUDGET_SET,
    { botId, ...patch },
  );
  if (!res || typeof res !== 'object') return null;
  if ('budget' in res) return res.budget ?? null;
  return res as BotBudgetConfig;
}

export async function getBotBudgetUsage(
  botId: string,
  dayUtc?: string,
): Promise<BotBudgetUsageSummary | null> {
  const res = await callBotRpc<BotBudgetUsageSummary | { usage?: BotBudgetUsageSummary | null } | null>(
    RPC_METHODS.BUDGET_USAGE,
    { botId, ...(dayUtc ? { dayUtc } : {}) },
  );
  if (!res || typeof res !== 'object') return null;
  if ('usage' in res && res.usage && typeof res.usage === 'object') {
    return { ...res, ...res.usage };
  }
  return res as BotBudgetUsageSummary;
}

export async function listBotCrew(
  botId?: string,
  status: 'active' | 'released' | 'all' = 'active',
): Promise<BotCrewAdoption[]> {
  const res = await callBotRpc<BotCrewAdoption[] | { crew?: BotCrewAdoption[]; adoptions?: BotCrewAdoption[] } | null>(
    RPC_METHODS.CREW_LIST,
    { botId, status },
  );
  const rows = Array.isArray(res)
    ? res
    : (Array.isArray(res?.crew) ? res.crew : (Array.isArray(res?.adoptions) ? res.adoptions : []));
  return rows.filter((row): row is BotCrewAdoption => Boolean(row && typeof row.sessionId === 'string'));
}

export async function adoptBotCrew(params: {
  botId: string;
  sessionId: string;
  workspaceId?: string;
  cwd?: string;
  title?: string;
  role?: string;
  shareRules?: boolean;
}): Promise<BotCrewAdoption | null> {
  const res = await callBotRpc<BotCrewAdoption | { adoption?: BotCrewAdoption } | null>(
    RPC_METHODS.CREW_ADOPT,
    params,
  );
  if (!res || typeof res !== 'object') return null;
  return 'adoption' in res && res.adoption ? res.adoption : (res as BotCrewAdoption);
}

export async function releaseBotCrew(sessionId: string, botId?: string, membershipEpoch?: number): Promise<void> {
  const result = await callBotRpc<{ ok?: boolean }>(RPC_METHODS.CREW_RELEASE, {
    sessionId, botId, membershipEpoch,
  });
  if (result?.ok === false) throw new BotRpcError('membership_epoch_mismatch', 'Crew membership changed', RPC_METHODS.CREW_RELEASE);
}

export async function readItemDecisions(botId: string, itemUid: string): Promise<BotDecisionTsvResult> {
  const res = await callBotRpc<BotDecisionTsvResult | BotDecisionRow[] | null>(
    RPC_METHODS.DECISIONS_READ,
    { botId, itemUid },
  );
  if (Array.isArray(res)) {
    return { rows: res };
  }
  if (!res || typeof res !== 'object') {
    return { rows: [] };
  }
  return {
    path: typeof res.path === 'string' ? res.path : undefined,
    header: Array.isArray(res.header) ? res.header : undefined,
    rows: Array.isArray(res.rows) ? res.rows : [],
  };
}

export async function listBotToolProblems(botId: string): Promise<BotToolProblem[]> {
  const res = await callBotRpc<BotToolProblem[] | { problems?: BotToolProblem[] } | null>(
    RPC_METHODS.TOOLS_PROBLEMS,
    { botId },
  );
  const rows = Array.isArray(res) ? res : (Array.isArray(res?.problems) ? res.problems : []);
  return rows.filter((row): row is BotToolProblem => Boolean(row && typeof row.message === 'string'));
}

export async function searchBotMemory(params: {
  botId: string;
  query: string;
  scope?: 'bot' | 'team' | 'project' | 'all';
  limit?: number;
}): Promise<BotMemorySearchHit[]> {
  const res = await callBotRpc<BotMemorySearchHit[] | { hits?: BotMemorySearchHit[]; results?: BotMemorySearchHit[] } | null>(
    RPC_METHODS.MEMORY_SEARCH,
    params,
  );
  const rows = Array.isArray(res)
    ? res
    : (Array.isArray(res?.hits) ? res.hits : (Array.isArray(res?.results) ? res.results : []));
  return rows.filter((row): row is BotMemorySearchHit => Boolean(row && typeof row.body === 'string'));
}

export async function approveGroupPlan(
  groupId: string,
  messageId: string,
  threadId?: string,
): Promise<unknown> {
  return callBotRpc(RPC_METHODS.GROUPS_APPROVE_PLAN, {
    groupId,
    messageId,
    ...(threadId ? { threadId } : {}),
  });
}

export async function setConnectorChannelRoute(params: {
  channel: string;
  accountId?: string;
  targetKind?: 'bot' | 'group';
  botId?: string | null;
  groupId?: string | null;
  threadId?: string | null;
  tasksEnabled?: boolean;
}): Promise<unknown> {
  return callBotRpc(RPC_METHODS.CONNECTORS_SET_ROUTE, params);
}

export async function setConnectorChannelTaskEnabled(params: {
  channel: string;
  accountId?: string;
  enabled: boolean;
}): Promise<unknown> {
  return callBotRpc('bots.connectors.setTaskEnabled', params);
}

export async function recordSkillDraft(
  botId: string,
  params: { goal?: string; maxFrames?: number; durationSec?: number } = {},
): Promise<BotSkillRecordDraftResult> {
  try {
    const res = await callBotRpc<BotSkillRecordDraftResult | null>(RPC_METHODS.SKILL_RECORD_DRAFT, {
      botId,
      ...params,
    });
    return res && typeof res === 'object' ? res : { ok: false, reason: 'capture_unavailable' };
  } catch (err) {
    if (err instanceof BotRpcError && (err.code === 'capture_unavailable' || err.code === 'unknown_method' || err.code === 'not_implemented')) {
      return { ok: false, reason: 'capture_unavailable', message: err.message };
    }
    throw err;
  }
}

export async function saveRecordedSkill(
  botId: string,
  params: { name: string; skillMd: string; description?: string },
): Promise<unknown> {
  return callBotRpc(RPC_METHODS.SKILL_RECORD_SAVE, { botId, ...params });
}

export async function getPetVoiceState(): Promise<PetVoiceState> {
  try {
    const res = await callBotRpc<PetVoiceState | null>(RPC_METHODS.VOICE_STATE);
    return res && typeof res === 'object' ? res : { ok: false, available: false, enabled: false, state: 'unavailable', reason: 'voice_unavailable' };
  } catch (err) {
    if (err instanceof BotRpcError) {
      return { ok: false, available: false, enabled: false, state: 'unavailable', reason: err.code || 'voice_unavailable', message: err.message };
    }
    return { ok: false, available: false, enabled: false, state: 'unavailable', reason: 'voice_unavailable' };
  }
}

export async function togglePetVoice(enabled: boolean): Promise<PetVoiceState> {
  try {
    const res = await callBotRpc<PetVoiceState | null>(RPC_METHODS.VOICE_TOGGLE, { enabled });
    return res && typeof res === 'object' ? res : { ok: false, available: false, enabled: false, state: 'unavailable', reason: 'voice_unavailable' };
  } catch (err) {
    if (err instanceof BotRpcError) {
      return { ok: false, available: false, enabled: false, state: 'unavailable', reason: err.code || 'voice_unavailable', message: err.message };
    }
    return { ok: false, available: false, enabled: false, state: 'unavailable', reason: 'voice_unavailable' };
  }
}

export type BotItemStatus = 'planned' | 'working' | 'review' | 'needs_you' | 'waiting' | 'parked' | 'done' | 'canceled';

export interface BotProjectOption {
  id: string;
  title: string;
  path?: string | null;
  kind?: 'project' | 'workspace' | 'cloud';
  hasLegacy?: boolean;
}

export interface BotResolvedPermissions {
  mode: string;
  isDefault: boolean;
  harnessPreset?: string | null;
  sourceLabel?: string | null;
}

export interface BotWorkerAgentOption {
  id: string;
  name: string;
  runtime: 'acp' | 'native';
  defaultModel?: string;
  models?: Array<{ id: string; name: string }>;
}

export async function listBotWorkerAgents(): Promise<BotWorkerAgentOption[]> {
  try {
    const res = await callBotRpc<{ workers?: BotWorkerAgentOption[] } | BotWorkerAgentOption[] | null>(
      RPC_METHODS.WORKER_AGENTS,
      {},
    );
    const rows = Array.isArray(res) ? res : (Array.isArray(res?.workers) ? res.workers : []);
    return rows.filter((row): row is BotWorkerAgentOption => Boolean(row && typeof row.id === 'string' && row.id.trim().length > 0));
  } catch (err) {
    if (err instanceof BotRpcError && (err.code === 'unknown_method' || err.code === 'not_implemented')) {
      return [];
    }
    return [];
  }
}

export async function listBotProjects(): Promise<BotProjectOption[]> {
  try {
    const res = await callBotRpc<{ projects?: BotProjectOption[]; items?: BotProjectOption[] } | BotProjectOption[] | null>(
      RPC_METHODS.PROJECTS_LIST,
      {},
    );
    const rows = Array.isArray(res) ? res : (Array.isArray(res?.projects) ? res.projects : (Array.isArray(res?.items) ? res.items : []));
    return rows.filter((row): row is BotProjectOption => Boolean(row && typeof row.id === 'string' && row.id.trim().length > 0));
  } catch (err) {
    if (err instanceof BotRpcError && (err.code === 'unknown_method' || err.code === 'not_implemented')) {
      return [];
    }
    throw err;
  }
}

export async function getResolvedBotPermissions(botId: string): Promise<BotResolvedPermissions | null> {
  try {
    const res = await callBotRpc<BotResolvedPermissions | null>(RPC_METHODS.PERMISSIONS_RESOLVED, { botId });
    if (res && typeof res === 'object' && typeof res.mode === 'string') {
      return res;
    }
    return null;
  } catch (err) {
    if (err instanceof BotRpcError && (err.code === 'unknown_method' || err.code === 'not_implemented')) {
      return null;
    }
    throw err;
  }
}

export async function reassignBotItem(params: {
  botId: string;
  uid: string;
  toBotId?: string | null;
  assigneeKind?: 'bot' | 'owner';
  reason?: string;
}): Promise<unknown> {
  return callBotRpc(RPC_METHODS.ITEMS_OWNER_REASSIGN, {
    botId: params.botId,
    uid: params.uid,
    id: params.uid,
    itemId: params.uid,
    ...(params.toBotId !== undefined ? { toBotId: params.toBotId } : {}),
    ...(params.assigneeKind ? { assigneeKind: params.assigneeKind } : {}),
    ...(params.reason?.trim() ? { reason: params.reason.trim() } : {}),
  });
}

export async function renameBotGroup(params: {
  groupId: string;
  name?: string;
  threadId?: string;
  threadTitle?: string;
}, options: BotRpcOptions = {}): Promise<{ group?: BotGroupRecord; thread?: BotGroupThread } | null> {
  return callBotRpc<{ group?: BotGroupRecord; thread?: BotGroupThread } | null>(RPC_METHODS.GROUPS_RENAME, params, options);
}

export interface BotWorkDiffParams {
  reviewUid?: string;
  botId?: string;
  itemUid?: string;
  dispatchId?: string;
  repoPath?: string;
  worktreePath?: string;
  baseRef?: string;
  targetRef?: string;
}

export interface BotWorkDiffFile {
  path: string;
  status?: string;
  additions?: number;
  deletions?: number;
}

export interface BotWorkDiffResult {
  reviewUid?: string;
  targetChanged?: boolean;
  checkoutChanged?: boolean;
  ok?: boolean;
  diff?: string;
  files?: Array<string | BotWorkDiffFile>;
  treeOid?: string | null;
  candidateOid?: string | null;
  targetOid?: string | null;
  headOid?: string | null;
  baseRef?: string | null;
  targetRef?: string | null;
  branchName?: string | null;
  dispatchId?: string | null;
  itemUid?: string | null;
  mergePreview?: {
    clean?: boolean;
    conflictFiles?: string[];
    conflicts?: string[];
    summary?: string;
  } | string | null;
  summary?: string | null;
}

export interface BotWorkMergeParams {
  botId?: string;
  itemUid?: string;
  reviewUid?: string;
  dispatchId?: string;
  repoPath?: string;
  worktreePath?: string;
  sourceRef?: string;
  targetRef?: string;
  expectedSourceTreeOid?: string;
  expectedTargetOid?: string;
  candidateDigest?: string;
  note?: string;
  strategy?: string;
}

export interface BotWorkMergeResult {
  ok?: boolean;
  dispatchId?: string | null;
  merged?: boolean;
  item?: Record<string, unknown>;
  review?: Record<string, unknown>;
  merge?: Record<string, unknown>;
  cleanup?: Record<string, unknown> | null;
}

export interface BotWorkDiscardParams {
  botId?: string;
  itemUid?: string;
  reviewUid?: string;
  dispatchId?: string;
  repoPath?: string;
  worktreePath?: string;
  branchName?: string;
  reason?: string;
}

export interface BotWorkDiscardResult {
  ok?: boolean;
  discarded?: boolean;
  dispatchId?: string | null;
  review?: Record<string, unknown> | null;
  cleanup?: Record<string, unknown> | null;
}

export async function workDiff(params: BotWorkDiffParams): Promise<BotWorkDiffResult> {
  const res = await callBotRpc<BotWorkDiffResult | null>(RPC_METHODS.WORK_DIFF, { ...params });
  return res && typeof res === 'object' ? res : { ok: false, diff: '' };
}

export async function workMerge(params: BotWorkMergeParams): Promise<BotWorkMergeResult> {
  const res = await callBotRpc<BotWorkMergeResult | null>(RPC_METHODS.WORK_MERGE, { ...params });
  if (!res?.ok) throw new Error('Merge did not complete cleanly. Please try again.');
  return res;
}

export async function workDiscard(params: BotWorkDiscardParams): Promise<BotWorkDiscardResult> {
  const res = await callBotRpc<BotWorkDiscardResult | null>(RPC_METHODS.WORK_DISCARD, { ...params });
  if (!res?.ok || !res.discarded) throw new Error('Discard did not complete cleanly. Please try again.');
  return res;
}

export async function updateBotWritableDirs(
  botId: string,
  writableDirs: string[],
): Promise<BotRecord | null> {
  const res = await callBotRpc<{ bot?: BotRecord } | BotRecord | null>(RPC_METHODS.UPDATE, {
    id: botId,
    botId,
    patch: { writableDirs },
    writableDirs,
  });
  if (!res || typeof res !== 'object') return null;
  return ('bot' in res && res.bot ? res.bot : res) as BotRecord;
}

export async function sweepQuietBotChats(openTabSessionIds: string[]): Promise<{ closedCount?: number; ok?: boolean } | null> {
  try {
    return await callBotRpc<{ closedCount?: number; ok?: boolean } | null>(RPC_METHODS.CHATS_SWEEP_QUIET, {
      openTabSessionIds: [...new Set(openTabSessionIds.filter((id) => typeof id === 'string' && id.trim().length > 0))],
    });
  } catch {
    return null;
  }
}
