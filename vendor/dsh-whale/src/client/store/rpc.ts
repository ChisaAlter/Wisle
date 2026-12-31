// HTTP JSON-RPC client, SSE event subscription, and mascot/avatar asset loaders for WhaleIsle Bots.

import {
  AUTH_STATES,
  LINK_STATES,
  RUNTIME_STATES,
  deriveTargetAccessGates,
  deriveTargetUxState,
  normalizeAuthState,
  normalizeLinkState,
  normalizeRuntimeState,
} from '../../../../../src/shared/env-contract/target-state.js';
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
  AUTH_STATES,
  LINK_STATES,
  RUNTIME_STATES,
  deriveTargetAccessGates,
  deriveTargetUxState,
  normalizeAuthState,
  normalizeLinkState,
  normalizeRuntimeState,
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
  parentSessionId?: string | null;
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
  defaultSideTitle?: boolean;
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

export type ExecutionTargetKind = 'local' | 'primary-cloud' | 'peer-device' | 'other-cloud';

export type TargetAuthState = 'restoring' | 'signed_out' | 'authenticated' | 'auth_expired';
export type TargetRuntimeState = 'active' | 'warming' | 'sleeping' | 'unknown' | 'online' | 'offline';
export type TargetLinkState = 'online' | 'reconnecting' | 'offline';

export interface TargetAccessGates {
  known: boolean;
  canControl: boolean;
  canDispatch: boolean;
}

export interface TargetUxState {
  kind: 'restoring' | 'auth_expired' | 'reconnecting' | 'warming' | 'sleeping' | 'active' | 'unknown';
  label: string;
  tone: 'neutral' | 'warn';
  quiet: boolean;
}

export interface ExecutionTargetRef {
  generationId?: number;
  authenticated?: boolean;
  targetKey?: string | null;
  connectionId?: string | null;
  kind: ExecutionTargetKind;
  provenanceKind?: ExecutionTargetKind;
  providerId?: string | null;
  endpointId?: string | null;
  nodeId?: string | null;
  spaceId?: string | null;
  origin?: string | null;
  displayName?: string | null;
  trustTier?: string | null;
  available?: boolean;
  disabledReason?: string | null;
  authState?: TargetAuthState | string | null;
  runtimeState?: TargetRuntimeState | string | null;
  linkState?: TargetLinkState | string | null;
  accessGates?: Partial<TargetAccessGates> | null;
}

export type BotHostKind =
  | ExecutionTargetKind
  | 'cloud-sandbox'
  | 'cloud-local-target'
  | 'device-shared';

export type BotHostState =
  | 'active'
  | 'frozen'
  | 'retired'
  | 'switching'
  | 'confirming'
  | 'committed_unhealthy'
  | 'remote_owned'
  | 'taken_over'
  | 'reconcile_pending';

export interface BotRecord {
  id: string;
  name: string;
  target?: ExecutionTargetRef | null;
  provenanceKind?: ExecutionTargetKind;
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
  automationState?: { runningWorkers?: number; enabledWebhooks?: number; activeImRoutes?: number };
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
  targetKey?: string | null;
  target?: ExecutionTargetRef | null;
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
  targetKey?: string | null;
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
  selfMachineId?: string | null;
  localNodeId?: string | null;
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
  targetKey?: string | null;
  hostKind?: BotHostKind;
  spaceId?: string | null;
  wakeConfirmed?: boolean;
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
  error?: { code?: string; message?: string; details?: unknown; data?: unknown };
}

export interface ModelCatalogOptions {
  passive?: boolean;
  interactive?: boolean;
  wake?: boolean;
  intent?: 'passive' | 'interactive';
}

export interface SharedEnvClientLike {
  targetKey: string;
  targetRef?: ExecutionTargetRef;
  generationId?: number;
  state?: string | null;
  authState?: TargetAuthState | string | null;
  runtimeState?: TargetRuntimeState | string | null;
  linkState?: TargetLinkState | string | null;
  accessGates?: Partial<TargetAccessGates> | null;
  fetchModelCatalog?: (signal?: AbortSignal, opts?: ModelCatalogOptions) => Promise<unknown>;
  botsRpc: (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  botsEvents: (options?: {
    signal?: AbortSignal;
    lastEventId?: string | null;
    onEvent?: (ev: { event?: string; data: string }) => void;
    onOpen?: () => void;
    onError?: (err: Error) => void;
  }) => { close: () => void; done?: Promise<void>; getLastEventId?: () => string | null };
}

export interface SharedEnvRegistryLike {
  get: (targetKey: string) => SharedEnvClientLike | null;
  list?: () => SharedEnvClientLike[];
  subscribe?: (listener: () => void) => () => void;
  resolveSessionTarget?: (sessionId: string) => string | null;
}

export function getSharedEnvRegistry(): SharedEnvRegistryLike | null {
  const globalObj = globalThis as unknown as { __DSH_ENV_REGISTRY__?: SharedEnvRegistryLike | null };
  return globalObj.__DSH_ENV_REGISTRY__ ?? null;
}

export type BotTargetBinding =
  | 'local'
  | { kind: 'remote'; targetKey: string }
  | 'unresolved';

/** Explicit 3-state botId -> target binding map (local | remote targetKey | unresolved). */
const botTargetBindings = new Map<string, BotTargetBinding>();

export function bindBotTargetBinding(botId: string, binding: BotTargetBinding | null | undefined): void {
  const cleanId = String(botId || '').trim();
  if (!cleanId) return;
  if (binding === null || binding === undefined) {
    botTargetBindings.delete(cleanId);
    return;
  }
  if (binding === 'local' || binding === 'unresolved') {
    botTargetBindings.set(cleanId, binding);
    return;
  }
  const cleanTarget = binding.targetKey.trim();
  if (!cleanTarget || cleanTarget === 'local') {
    botTargetBindings.set(cleanId, 'unresolved');
    return;
  }
  botTargetBindings.set(cleanId, { kind: 'remote', targetKey: cleanTarget });
}

export function getBotTargetBinding(botId: string): BotTargetBinding | null {
  return botTargetBindings.get(String(botId || '').trim()) ?? null;
}

export function replaceBotTargetBindings(next: ReadonlyMap<string, BotTargetBinding>): void {
  botTargetBindings.clear();
  for (const [botId, binding] of next.entries()) {
    bindBotTargetBinding(botId, binding);
  }
}

export function bindBotTargetKey(botId: string, targetKey: string | null | undefined): void {
  const key = targetKey?.trim();
  bindBotTargetBinding(botId, key == null || key === 'local' ? key : { kind: 'remote', targetKey: key });
}

export function getBotTargetKey(botId: string): string | null {
  const binding = getBotTargetBinding(botId);
  if (!binding) return null;
  if (binding === 'local') return 'local';
  if (binding === 'unresolved') return null;
  return binding.targetKey;
}

export function clearBotTargetKeys(): void {
  botTargetBindings.clear();
}

export function getBotsApiBase(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const custom = (window as unknown as { __DSH_BOTS_API_BASE__?: string }).__DSH_BOTS_API_BASE__;
  return typeof custom === 'string' ? custom.replace(/\/+$/, '') : '';
}

function executionKind(kind: BotHostKind | undefined): ExecutionTargetKind | undefined {
  if (kind === 'cloud-sandbox') return 'primary-cloud';
  if (kind === 'device-shared' || kind === 'cloud-local-target') return 'peer-device';
  return kind;
}

const TARGET_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  TARGET_SLEEPING: '云端空间休眠中，正在等待唤醒',
  TARGET_WARMING: '云端空间启动中，请稍候',
  TARGET_AUTH_EXPIRED: '云端登录已过期，请重新登录',
  TARGET_UNRESOLVED: '暂未定位到该队友所在环境，请稍候或刷新',
  TARGET_UNAVAILABLE: '队友所在环境暂不可用，请检查连接后重试',
  TARGET_MISMATCH: '队友与当前环境不匹配，请刷新后重试',
  TARGET_AMBIGUOUS: '存在多个匹配环境，请指定目标账号后重试',
  TARGET_CHANGED: '队友连接已更换，请刷新后重试',
});

export interface ClientTargetAxes {
  authState: TargetAuthState;
  runtimeState: TargetRuntimeState;
  linkState: TargetLinkState;
  accessGates: TargetAccessGates;
}

export function readClientTargetAxes(client: SharedEnvClientLike): ClientTargetAxes {
  const target = client.targetRef;
  const rawAuth = client.authState ?? target?.authState;
  const authState = rawAuth != null
    ? (normalizeAuthState(rawAuth) as TargetAuthState)
    : (target?.authenticated === false ? (AUTH_STATES.AUTH_EXPIRED as TargetAuthState) : (AUTH_STATES.AUTHENTICATED as TargetAuthState));

  const rawRuntime = client.runtimeState ?? target?.runtimeState ?? client.state;
  const runtimeState = rawRuntime != null
    ? (normalizeRuntimeState(rawRuntime) as TargetRuntimeState)
    : (RUNTIME_STATES.ACTIVE as TargetRuntimeState);

  const rawLink = client.linkState ?? target?.linkState ?? client.state;
  const linkState = rawLink != null
    ? (normalizeLinkState(rawLink) as TargetLinkState)
    : (target?.available === false ? (LINK_STATES.RECONNECTING as TargetLinkState) : (LINK_STATES.ONLINE as TargetLinkState));

  const rawGates = client.accessGates ?? target?.accessGates ?? null;
  const derivedGates = deriveTargetAccessGates({
    authState,
    runtimeState,
    linkState,
    liveGenerationValid: target?.available !== false,
  }) as TargetAccessGates;
  const accessGates: TargetAccessGates = rawGates
    ? {
      known: typeof rawGates.known === 'boolean' ? rawGates.known : derivedGates.known,
      canControl: typeof rawGates.canControl === 'boolean' ? rawGates.canControl : derivedGates.canControl,
      canDispatch: typeof rawGates.canDispatch === 'boolean' ? rawGates.canDispatch : derivedGates.canDispatch,
    }
    : derivedGates;

  return { authState, runtimeState, linkState, accessGates };
}

export function isBotTargetActiveForPolling(target: ClientTargetAxes & { available?: boolean }): boolean {
  return target.authState === AUTH_STATES.AUTHENTICATED
    && target.linkState === LINK_STATES.ONLINE
    && target.runtimeState !== RUNTIME_STATES.SLEEPING
    && target.runtimeState !== RUNTIME_STATES.WARMING
    && target.runtimeState !== RUNTIME_STATES.OFFLINE
    && target.accessGates.canControl
    && target.accessGates.canDispatch
    && target.available !== false;
}

export interface RegisteredBotTarget extends ExecutionTargetRef {
  targetKey: string;
  spaceId: string | null;
  authState: TargetAuthState;
  runtimeState: TargetRuntimeState;
  linkState: TargetLinkState;
  accessGates: TargetAccessGates;
  uxState: TargetUxState;
}

export function registeredBotTargets(): RegisteredBotTarget[] {
  return (getSharedEnvRegistry()?.list?.() ?? []).flatMap((client) => {
    const target = client.targetRef;
    if (!target || !client.targetKey || client.targetKey === 'local' || target.kind === 'local') return [];
    const axes = readClientTargetAxes(client);
    if (axes.authState === AUTH_STATES.SIGNED_OUT || axes.authState === AUTH_STATES.AUTH_EXPIRED) return [];
    return [{
      ...target,
      targetKey: client.targetKey,
      generationId: client.generationId ?? target.generationId,
      spaceId: target.spaceId ?? null,
      ...axes,
      uxState: deriveTargetUxState(axes) as TargetUxState,
    }];
  });
}

export function registeredActiveBotTargets(): RegisteredBotTarget[] {
  return registeredBotTargets().filter(isBotTargetActiveForPolling);
}

// Explicit 3-state binding: absent binding = local bot, `'unresolved'` = reject
// without touching local fetch, remote binding = route strictly to that client.
function resolveRemoteEnvClient(method: string, options: BotRpcOptions, params: Record<string, unknown>): SharedEnvClientLike | null {
  const kind = executionKind(options.hostKind);
  const explicit = options.targetKey?.trim();
  const spaceId = options.spaceId?.trim();
  const reject = (code: string): never => {
    throw new BotRpcError(code, TARGET_ERROR_MESSAGES[code] ?? TARGET_ERROR_MESSAGES.TARGET_UNAVAILABLE, method);
  };
  const registry = getSharedEnvRegistry();
  const sessions = [params.sessionId, params.chatId, params.homeSessionId, params.toChatId];
  const sessionKeys = new Set<string>();
  for (const session of sessions) {
    if (typeof session !== 'string' || !session) continue;
    const owner = registry?.resolveSessionTarget?.(session);
    if (owner) sessionKeys.add(owner);
    else if (/^[0-9a-f]{64}(?::|$)/.test(session)) return reject('TARGET_UNAVAILABLE');
  }
  if (explicit === 'local' || kind === 'local') {
    if (sessionKeys.size) return reject('TARGET_MISMATCH');
    if ((explicit && explicit !== 'local') || (kind && kind !== 'local') || spaceId) return reject('TARGET_MISMATCH');
    return null;
  }
  const botIds = [options.botId, params.botId, params.ownerBotId, ...(Array.isArray(params.botIds) ? params.botIds : [])];
  const bindings = new Set<string>();
  let sawLocalBinding = false;
  let sawUnresolvedBinding = false;
  for (const id of botIds) {
    if (typeof id !== 'string' || !id.trim()) continue;
    const binding = getBotTargetBinding(id);
    if (!binding) continue;
    if (binding === 'local') {
      sawLocalBinding = true;
    } else if (binding === 'unresolved') {
      sawUnresolvedBinding = true;
    } else {
      bindings.add(binding.targetKey);
    }
  }
  for (const key of sessionKeys) bindings.add(key);
  if (sawUnresolvedBinding && !explicit) return reject('TARGET_UNRESOLVED');
  if (sawLocalBinding && bindings.size > 0) return reject('TARGET_MISMATCH');
  if (bindings.size > 1 || (explicit && bindings.size && !bindings.has(explicit))) return reject('TARGET_MISMATCH');
  const key = explicit || [...bindings][0];
  if (!key && !kind && !spaceId) return null;
  if (!registry) return reject('TARGET_UNAVAILABLE');

  // Decouple transport targetKey from provenanceKind: peer-device bots relayed
  // through the primary-cloud hub match the hub's real transport client.
  const matchesMeta = (client: SharedEnvClientLike): boolean => {
    const target = client.targetRef;
    if (client.targetKey === 'local' || target?.kind === 'local') return false;
    const kindMatches = !kind || target?.kind === kind || (kind === 'peer-device' && target?.kind === 'primary-cloud');
    const spaceMatches = !spaceId || target?.spaceId === spaceId;
    return kindMatches && spaceMatches;
  };
  const assertClientReady = (client: SharedEnvClientLike): void => {
    const axes = readClientTargetAxes(client);
    if (axes.authState === AUTH_STATES.AUTH_EXPIRED || axes.authState === AUTH_STATES.SIGNED_OUT) {
      reject('TARGET_AUTH_EXPIRED');
    }
    if (axes.accessGates.canControl === false) {
      reject('TARGET_UNAVAILABLE');
    }
    if (axes.linkState === LINK_STATES.RECONNECTING || axes.linkState === LINK_STATES.OFFLINE) {
      reject('TARGET_UNAVAILABLE');
    }
    // Peer bots live on their origin machine and are served by the space hub's
    // botsRpc; the cloud sandbox sleeping or warming does not block that route.
    const peerViaSpaceHub = kind === 'peer-device' && client.targetRef?.kind === 'primary-cloud';
    if (!options.wakeConfirmed && !peerViaSpaceHub) {
      if (axes.runtimeState === RUNTIME_STATES.SLEEPING) reject('TARGET_SLEEPING');
      if (axes.runtimeState === RUNTIME_STATES.WARMING) reject('TARGET_WARMING');
    }
    if (axes.authState === AUTH_STATES.RESTORING) {
      reject('TARGET_WARMING');
    }
    if (
      client.targetRef?.available === false
      && axes.runtimeState !== RUNTIME_STATES.SLEEPING
      && axes.runtimeState !== RUNTIME_STATES.WARMING
    ) {
      reject('TARGET_UNAVAILABLE');
    }
  };
  if (key) {
    const client = registry.get(key);
    if (!client) return reject('TARGET_UNAVAILABLE');
    if (client.targetKey !== key || !matchesMeta(client)) return reject('TARGET_MISMATCH');
    assertClientReady(client);
    return client;
  }
  const candidates = (registry.list?.() ?? []).filter(matchesMeta);
  if (candidates.length !== 1) return reject(candidates.length ? 'TARGET_AMBIGUOUS' : 'TARGET_UNAVAILABLE');
  assertClientReady(candidates[0]);
  return candidates[0];
}

export async function callBotRpc<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  options: BotRpcOptions = {},
): Promise<T> {
  const remoteClient = resolveRemoteEnvClient(method, options, params);
  if (remoteClient) {
    try {
      const raw = await remoteClient.botsRpc(method, params, options.signal);
      if (getSharedEnvRegistry()?.get(remoteClient.targetKey) !== remoteClient) {
        throw new BotRpcError('TARGET_CHANGED', '队友连接已更换，请刷新后重试', method);
      }
      if (raw && typeof raw === 'object' && 'ok' in (raw as Record<string, unknown>)) {
        const envelope = raw as RpcEnvelope<T>;
        if (envelope.ok !== true) {
          const code = String(envelope.error?.code ?? 'remote_rpc_error');
          const message = String(envelope.error?.message ?? 'Remote bot RPC failed');
          throw new BotRpcError(code, message, method, envelope.error?.details ?? envelope.error?.data);
        }
        return envelope.result as T;
      }
      return raw as T;
    } catch (err) {
      if (err instanceof BotRpcError) throw err;
      const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
        ? String((err as { code: string }).code)
        : 'remote_rpc_error';
      const msg = err instanceof Error ? err.message : String(err);
      throw new BotRpcError(code, msg, method, err);
    }
  }

  const url = `${getBotsApiBase()}/dsh-bots/rpc`;
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
    signal: options.signal,
  });

  let payload: RpcEnvelope<T> | null = null;
  try {
    payload = (await response.json()) as RpcEnvelope<T>;
  } catch (parseErr) {
    if (!response.ok) {
      throw new BotRpcError(`http_${response.status}`, response.statusText || 'RPC request failed', method, parseErr);
    }
    throw new BotRpcError('invalid_json', 'Malformed JSON response from bots RPC', method, parseErr);
  }

  if (!response.ok || !payload || payload.ok !== true) {
    const rawPayload = (payload && typeof payload === 'object' ? payload : null) as Record<string, unknown> | null;
    const errObj = payload?.error;
    const code = String(errObj?.code ?? rawPayload?.errorCode ?? rawPayload?.code ?? `http_${response.status}`);
    const message = String(errObj?.message ?? rawPayload?.message ?? response.statusText ?? 'RPC failed');
    throw new BotRpcError(code, message, method, errObj?.details ?? errObj?.data ?? rawPayload, response.status);
  }
  return payload.result as T;
}

export interface BotEventsHostTarget {
  hostKind: BotHostKind;
  targetKey?: string | null;
  spaceId?: string | null;
}

export interface BotEventsHandlers {
  onChanged: (scope: BotChangeScope) => void;
  onReady?: (meta?: { hostKind: BotHostKind; spaceId: string | null; targetKey?: string | null }) => void;
  onReconnect?: (meta?: { hostKind: BotHostKind; spaceId: string | null; targetKey?: string | null }) => void;
  onError?: (error: unknown) => void;
}

const SSE_MIN_DELAY_MS = 1000;
const SSE_MAX_DELAY_MS = 30_000;

function parseEventData(
  raw: string,
  hostKind: BotHostKind,
  spaceId: string | null,
  targetKey: string | null = null,
): BotChangeScope {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const scope = readBotChangeScope(parsed) as BotChangeScope | undefined;
    const ts = typeof parsed.ts === 'number' ? parsed.ts : Date.now();
    return {
      ...(scope ?? {}),
      hostKind,
      spaceId,
      targetKey: targetKey ?? (typeof scope?.targetKey === 'string' ? scope.targetKey : null),
      ts,
    };
  } catch (err) {
    console.warn('[dsh-bots] Failed to parse SSE bots:changed payload', err);
    return { hostKind, spaceId, targetKey, ts: Date.now() };
  }
}

function subscribeRemoteTargetBotEvents(
  target: BotEventsHostTarget,
  handlers: BotEventsHandlers,
  client: SharedEnvClientLike,
  intent: 'passive' | 'interactive' = 'interactive',
): () => void {
  const spaceId = target.spaceId ?? client.targetRef?.spaceId ?? null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let hasOpened = false;
  let closed = false;
  const isBlockedForPassive = () => {
    if (intent !== 'passive') return false;
    const axes = readClientTargetAxes(client);
    return !isBotTargetActiveForPolling({
      ...axes,
      available: client.targetRef?.available,
    });
  };
  const current = () => !closed && getSharedEnvRegistry()?.get(client.targetKey) === client;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sub: ReturnType<SharedEnvClientLike['botsEvents']> | undefined;
  let backoff = 500;
  const schedule = () => {
    if (!current() || isBlockedForPassive()) return;
    timer = setTimeout(connect, backoff);
    backoff = Math.min(30_000, backoff * 2);
  };
  const connect = () => {
    if (!current() || isBlockedForPassive()) return;
    const lastEventId = sub?.getLastEventId?.();
    try {
      sub = client.botsEvents({
        signal: controller?.signal,
        lastEventId,
        onOpen: () => {
          if (!current()) return;
          const reconnected = hasOpened;
          hasOpened = true;
          backoff = 500;
          const meta = { hostKind: target.hostKind, spaceId, targetKey: client.targetKey };
          handlers.onReady?.(meta);
          if (reconnected) handlers.onReconnect?.(meta);
        },
        onEvent: ev => {
          if (!current()) return;
          if (ev.event === 'ready') return;
          handlers.onChanged(parseEventData(ev.data, target.hostKind, spaceId, client.targetKey));
        },
        onError: error => { if (current() && !isBlockedForPassive()) handlers.onError?.(error); },
      });
      // Both authenticated transports report errors to onError and reject
      // done. Observe both graceful EOF and failure without leaking rejections.
      void sub.done?.then(schedule, schedule);
    } catch (error) {
      if (!isBlockedForPassive()) handlers.onError?.(error);
      schedule();
    }
  };
  connect();
  return () => {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    controller?.abort();
    sub?.close();
  };
}

function subscribeLocalHostBotEvents(handlers: BotEventsHandlers): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {
      // No-op in non-browser contexts.
    };
  }

  let source: EventSource | null = null;
  let retryTimer: number | null = null;
  let retryDelay = SSE_MIN_DELAY_MS;
  let hasConnectedOnce = false;
  let closed = false;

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

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    const delay = retryDelay;
    retryDelay = Math.min(SSE_MAX_DELAY_MS, Math.round(retryDelay * 1.8));
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    closeSource();
    const url = `${getBotsApiBase()}/dsh-bots/events`;
    const es = new EventSource(url, { withCredentials: true });
    source = es;

    const handleReady = () => {
      if (closed || source !== es) return;
      const reconnected = hasConnectedOnce;
      hasConnectedOnce = true;
      retryDelay = SSE_MIN_DELAY_MS;
      handlers.onReady?.({ hostKind: 'local', spaceId: null, targetKey: 'local' });
      if (reconnected) {
        handlers.onReconnect?.({ hostKind: 'local', spaceId: null, targetKey: 'local' });
      }
    };

    const handleChangeEvent = (event: Event) => {
      if (closed || source !== es) return;
      const msg = event as MessageEvent<string>;
      handlers.onChanged(parseEventData(msg.data, 'local', null, 'local'));
    };

    es.addEventListener('ready', handleReady);
    es.addEventListener('open', () => {
      if (closed || source !== es) return;
      retryDelay = SSE_MIN_DELAY_MS;
    });
    es.addEventListener('bots:changed', handleChangeEvent);
    es.addEventListener('placement:changed', handleChangeEvent);
    es.onerror = (err) => {
      if (source !== es) return;
      handlers.onError?.(err);
      closeSource();
      if (!closed) scheduleReconnect();
    };
  };

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && !source && !closed) {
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
  };
}

export function subscribeBotEvents(
  handlers: BotEventsHandlers,
  options?: { hosts?: readonly BotEventsHostTarget[]; intent?: 'passive' | 'interactive' },
): () => void {
  const intent = options?.intent ?? 'interactive';
  const hostList = options?.hosts && options.hosts.length > 0
    ? options.hosts
    : [{ hostKind: 'local' as BotHostKind, targetKey: 'local', spaceId: null }];
  const seen = new Set<string>();
  const disposers: Array<() => void> = [];
  for (const host of hostList) {
    try {
      const client = resolveRemoteEnvClient('bots.events', host, {});
      const key = client?.targetKey ?? 'local';
      if (seen.has(key)) continue;
      seen.add(key);
      disposers.push(client
        ? subscribeRemoteTargetBotEvents(host, handlers, client, intent)
        : subscribeLocalHostBotEvents(handlers));
    } catch (error) {
      if (
        intent === 'passive'
        && error instanceof BotRpcError
        && (error.code === 'TARGET_SLEEPING' || error.code === 'TARGET_WARMING' || error.code === 'TARGET_AUTH_EXPIRED')
      ) {
        continue;
      }
      handlers.onError?.(error);
    }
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
  options: BotRpcOptions = {},
): Promise<unknown> {
  return callBotRpc(RPC_METHODS.GROUPS_APPROVE_PLAN, {
    groupId,
    messageId,
    ...(threadId ? { threadId } : {}),
  }, options);
}

export async function setConnectorChannelRoute(params: {
  channel: string;
  accountId?: string;
  targetKind?: 'bot' | 'group';
  botId?: string | null;
  groupId?: string | null;
  threadId?: string | null;
  tasksEnabled?: boolean;
}, options: BotRpcOptions = {}): Promise<unknown> {
  const rpcOpts: BotRpcOptions = params.botId && !options.botId ? { ...options, botId: params.botId } : options;
  return callBotRpc(RPC_METHODS.CONNECTORS_SET_ROUTE, params, rpcOpts);
}

export async function setConnectorChannelTaskEnabled(params: {
  channel: string;
  accountId?: string;
  enabled: boolean;
}, options: BotRpcOptions = {}): Promise<unknown> {
  return callBotRpc('bots.connectors.setTaskEnabled', params, options);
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

export async function listBotWorkerAgents(
  botId?: string,
  options: BotRpcOptions = {},
): Promise<BotWorkerAgentOption[]> {
  try {
    const rpcOpts: BotRpcOptions = botId && !options.botId ? { ...options, botId } : options;
    const res = await callBotRpc<{ workers?: BotWorkerAgentOption[] } | BotWorkerAgentOption[] | null>(
      RPC_METHODS.WORKER_AGENTS,
      botId ? { botId } : {},
      rpcOpts,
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

export async function listBotProjects(
  botId?: string,
  options: BotRpcOptions = {},
): Promise<BotProjectOption[]> {
  try {
    const rpcOpts: BotRpcOptions = botId && !options.botId ? { ...options, botId } : options;
    const res = await callBotRpc<{ projects?: BotProjectOption[]; items?: BotProjectOption[] } | BotProjectOption[] | null>(
      RPC_METHODS.PROJECTS_LIST,
      botId ? { botId } : {},
      rpcOpts,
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

export async function sweepQuietBotChats(
  openTabSessionIds: string[],
  options: BotRpcOptions = {},
): Promise<{ closedCount?: number; ok?: boolean } | null> {
  try {
    return await callBotRpc<{ closedCount?: number; ok?: boolean } | null>(RPC_METHODS.CHATS_SWEEP_QUIET, {
      openTabSessionIds: [...new Set(openTabSessionIds.filter((id) => typeof id === 'string' && id.trim().length > 0))],
    }, options);
  } catch {
    return null;
  }
}
