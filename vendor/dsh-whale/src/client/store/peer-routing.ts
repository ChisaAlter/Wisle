// Pure peer-federation ID parsing, non-botId entity routing extraction,
// dual-Space mount resolution, and read-only cloud access policy helpers.

import type { BotCloudProxyConfig, BotHostKind, BotRecord } from './rpc';

const PEER_ID_PREFIX = 'peer~';
const PEER_MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;

const HARD_BLOCKED_DEVICE_STATES = new Set(['tombstone', 'foreign', 'stopped', 'signed-out']);
const READ_ONLY_EXEMPT_DEVICE_STATES = new Set(['broken', 'unpaired', 'orphaned']);

const PEER_SCALAR_PARAM_KEYS = [
  'botId',
  'groupId',
  'itemUid',
  'uid',
  'itemId',
  'reviewUid',
  'automationId',
  'waitId',
  'workId',
  'dispatchId',
  'id',
  'sessionId',
  'chatId',
] as const;

const PEER_ARRAY_PARAM_KEYS = ['botIds', 'uids', 'ids'] as const;

export interface ParsedPeerEntityId {
  machineId: string;
  localRawId: string;
}

/**
 * Losslessly parse `peer~<machineId>~<localRawId>` by splitting strictly on the
 * first 2 `~` delimiters and validating `<machineId>` against `^mch_[0-9a-f]{32}$`.
 * Accepts optional `cloud:<spaceId>:` prefix on virtualized session IDs.
 * Any `~` characters inside `<localRawId>` are preserved verbatim.
 */
export function parsePeerEntityId(raw: unknown): ParsedPeerEntityId | null {
  if (typeof raw !== 'string') return null;
  let id = raw.trim();
  if (!id) return null;
  if (id.startsWith('cloud:')) {
    const firstColon = id.indexOf(':');
    const secondColon = id.indexOf(':', firstColon + 1);
    if (secondColon > firstColon) {
      id = id.slice(secondColon + 1);
    }
  }
  if (!id.startsWith(PEER_ID_PREFIX)) return null;
  const secondTilde = id.indexOf('~', PEER_ID_PREFIX.length);
  if (secondTilde <= PEER_ID_PREFIX.length) return null;
  const machineId = id.slice(PEER_ID_PREFIX.length, secondTilde);
  if (!PEER_MACHINE_ID_RE.test(machineId)) return null;
  const localRawId = id.slice(secondTilde + 1);
  if (!localRawId) return null;
  return { machineId, localRawId };
}

export function isPeerEntityId(raw: unknown): boolean {
  return parsePeerEntityId(raw) !== null;
}

/**
 * Inspect RPC params/options for any peer-prefixed entity ID (`botId`, `groupId`,
 * `itemUid`, `uid`, `automationId`, `workId`, `id`, `botIds`, `uids`, `items[].uid`, etc.)
 * so non-`botId` peer calls route to Account Hub instead of falling back to `local`.
 */
export function findPeerEntityInParams(
  params: Record<string, unknown> | undefined,
  options?: { botId?: string },
): { entityId: string; parsed: ParsedPeerEntityId } | null {
  if (options?.botId) {
    const parsed = parsePeerEntityId(options.botId);
    if (parsed) return { entityId: options.botId.trim(), parsed };
  }
  if (!params || typeof params !== 'object') return null;
  for (const key of PEER_SCALAR_PARAM_KEYS) {
    const val = params[key];
    if (typeof val === 'string') {
      const parsed = parsePeerEntityId(val);
      if (parsed) return { entityId: val.trim(), parsed };
    }
  }
  for (const key of PEER_ARRAY_PARAM_KEYS) {
    const list = params[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        const parsed = parsePeerEntityId(item);
        if (parsed) return { entityId: item.trim(), parsed };
      }
    }
  }
  const items = params.items;
  if (Array.isArray(items)) {
    for (const entry of items) {
      if (entry && typeof entry === 'object') {
        const uid = (entry as { uid?: unknown; id?: unknown }).uid ?? (entry as { id?: unknown }).id;
        if (typeof uid === 'string') {
          const parsed = parsePeerEntityId(uid);
          if (parsed) return { entityId: uid.trim(), parsed };
        }
      }
    }
  }
  return null;
}

/**
 * Resolve the ordered, deduplicated list of mounted cloud spaces from a dual-Space config:
 * `accountHubSpaceId` is mounted first alongside optional `activeTeamSpaceId` (or legacy `activeSpaceId`).
 */
export function getMountedCloudSpaces(cfg: BotCloudProxyConfig): string[] {
  if (!cfg.proxyBaseUrl) return [];
  const spaces: string[] = [];
  const add = (value: string | null | undefined) => {
    const clean = typeof value === 'string' ? value.trim() : '';
    if (clean && !spaces.includes(clean)) {
      spaces.push(clean);
    }
  };
  add(cfg.accountHubSpaceId);
  add(cfg.activeTeamSpaceId);
  if (spaces.length === 0) {
    add(cfg.activeSpaceId);
  }
  return spaces;
}

/**
 * Exact self-echo predicate per design spec §2.10 #3:
 * suppress ONLY when `shareSource === 'live-peer'` AND `originMachineId === selfMachineId`.
 * NEVER suppresses promoted `cloud-sandbox` items that carry a bare `originMachineId`.
 */
export function isLivePeerSelfEcho(
  item: { id?: string; shareSource?: string | null; originMachineId?: string | null } | null | undefined,
  selfMachineId: string | null | undefined,
): boolean {
  const cleanSelf = typeof selfMachineId === 'string' ? selfMachineId.trim() : '';
  if (!cleanSelf || !item || item.shareSource !== 'live-peer') {
    return false;
  }
  const origin = typeof item.originMachineId === 'string' && item.originMachineId.trim()
    ? item.originMachineId.trim()
    : (parsePeerEntityId(item.id)?.machineId ?? '');
  return Boolean(origin && origin === cleanSelf);
}

/**
 * Evaluate read-only cloud Bot browsing vs full paired-device Team Space access.
 * - Hard-blocked states (`tombstone`, `foreign`, `stopped`, `signed-out`) are ALWAYS blocked.
 * - `broken`, `unpaired`, `orphaned` with an active signed-in session allow read-only Account Hub
 *   browsing (`canBrowseCloud: true`) while keeping paired Team Space access gated (`canUseActiveTeamSpace: false`).
 */
export function evaluateCloudDeviceAccess(
  signedIn: boolean,
  deviceState: Record<string, unknown> | string | undefined,
): { canBrowseCloud: boolean; canUseActiveTeamSpace: boolean } {
  if (!signedIn) {
    return { canBrowseCloud: false, canUseActiveTeamSpace: false };
  }
  const stateName = typeof deviceState === 'string'
    ? deviceState.trim().toLowerCase()
    : (typeof deviceState?.state === 'string' ? deviceState.state.trim().toLowerCase() : '');
  if (stateName && HARD_BLOCKED_DEVICE_STATES.has(stateName)) {
    return { canBrowseCloud: false, canUseActiveTeamSpace: false };
  }
  const canConnect = typeof deviceState === 'object' && deviceState !== null && typeof deviceState.canConnect === 'boolean'
    ? deviceState.canConnect
    : (stateName ? stateName === 'active' : true);
  if (canConnect) {
    return { canBrowseCloud: true, canUseActiveTeamSpace: true };
  }
  if (READ_ONLY_EXEMPT_DEVICE_STATES.has(stateName)) {
    return { canBrowseCloud: true, canUseActiveTeamSpace: false };
  }
  return { canBrowseCloud: false, canUseActiveTeamSpace: false };
}

/**
 * Verify `accountHubSpaceId` from cloud runtime snapshot (never falls back to `spaces[0]`).
 */
export function resolveVerifiedAccountHubSpaceIdFromState(
  rawState: Record<string, unknown> | null | undefined,
): string | null {
  if (!rawState || !rawState.signedIn) return null;
  const userObj = rawState.user as Record<string, unknown> | null | undefined;
  const candidate = typeof rawState.accountHubSpaceId === 'string' && rawState.accountHubSpaceId.trim()
    ? rawState.accountHubSpaceId.trim()
    : (typeof userObj?.accountHubSpaceId === 'string' && userObj.accountHubSpaceId.trim()
      ? userObj.accountHubSpaceId.trim()
      : null);
  if (!candidate) return null;
  const spaces = Array.isArray(rawState.spaces) ? rawState.spaces : [];
  if (spaces.length === 0) return candidate;
  const matched = spaces.find((sp) => {
    if (!sp || typeof sp !== 'object') return false;
    const rec = sp as Record<string, unknown>;
    const id = String(rec.id ?? rec.spaceId ?? '').trim();
    return id === candidate;
  }) as Record<string, unknown> | undefined;
  if (!matched) return null;
  const kind = String(matched.kind ?? matched.type ?? '').trim().toLowerCase();
  if (kind && kind !== 'personal') return null;
  const userId = String(userObj?.id ?? userObj?.userId ?? '').trim();
  const ownerUserId = typeof matched.ownerUserId === 'string' ? matched.ownerUserId.trim() : '';
  if (userId && ownerUserId && ownerUserId !== userId) return null;
  return candidate;
}

/**
 * Derive stable host scope string for fold keys and group deduplication.
 * Local bots keep `'local'` for backward-compatible persisted fold state.
 */
export function botHostScopeOf(
  bot: Pick<BotRecord, 'id' | 'activeHostKind' | 'spaceId' | 'shareSource' | 'originMachineId'> | null | undefined,
): string {
  if (!bot) return 'local';
  const parsedPeer = parsePeerEntityId(bot.id);
  const isPeer = bot.activeHostKind === 'device-shared'
    || bot.shareSource === 'live-peer'
    || Boolean(parsedPeer);
  if (isPeer) {
    const machineId = (typeof bot.originMachineId === 'string' && bot.originMachineId.trim())
      || parsedPeer?.machineId
      || 'peer';
    return bot.spaceId ? `device-shared:${bot.spaceId}:${machineId}` : `device-shared:${machineId}`;
  }
  const hostKind: BotHostKind = bot.activeHostKind ?? 'local';
  if (hostKind === 'local') return 'local';
  return bot.spaceId ? `${hostKind}:${bot.spaceId}` : hostKind;
}
