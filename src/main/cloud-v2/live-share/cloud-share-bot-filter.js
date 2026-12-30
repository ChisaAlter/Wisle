'use strict';

/**
 * Pure mixed-group and cross-Bot aggregate filtering helpers for `cloud-share-exclusions.js`
 * and `cloud-share-dispatch.js`.
 */

const path = require('node:path');
const {
  DSH_BOTS_BLOCKED_METHODS,
  forwardDshBotsRpc,
  isAllowedDshBotsMutateMethod,
  isAllowedDshBotsReadMethod,
} = require('../../../shared/dshd-host-tunnel');
const { createCloudError, isPlainObject } = require('../../crypto-envelope');

const MIXED_GROUP_PRECHECK_METHODS = Object.freeze(new Set([
  'bots.groups.read', 'bots.groups.messages', 'bots.groups.items',
  'bots.groups.send', 'bots.groups.approvePlan', 'bots.groups.newThread',
  'bots.groups.stop', 'bots.groups.rename',
  'bots.memory.teamRead', 'bots.memory.team.read',
  'bots.memory.teamWrite', 'bots.memory.team.write',
  'bots.memory.search',
]));

const MIXED_GROUP_BLOCKED_METHODS = Object.freeze(new Set([
  'bots.groups.read', 'bots.groups.messages', 'bots.groups.items',
  'bots.groups.send', 'bots.groups.approvePlan', 'bots.groups.newThread',
  'bots.groups.stop', 'bots.groups.rename',
  'bots.memory.teamWrite', 'bots.memory.team.write',
]));

const TEAM_MEMORY_READ_METHODS = Object.freeze(new Set([
  'bots.memory.teamRead', 'bots.memory.team.read',
]));

const AGGREGATE_BOT_FILTER_METHODS = Object.freeze(new Set([
  'bots.list', 'bots.groups.list', 'bots.memory.teamRead', 'bots.memory.team.read',
  'bots.memory.search', 'bots.chats.search', 'bots.roster', 'bots.activity', 'bots.work.list',
  'bots.items.list', 'bots.items.owner.list', 'bots.automations.list', 'bots.access.list', 'bots.upNext.list',
  'bots.projects.list', 'bots.projects.history',
  'bots.crew.list', 'bots.crew.candidates',
  'bots.connectors.routes', 'bots.connectors.webhooks.list',
  'bots.automations.claims', 'bots.taskDeck.standing.list',
]));

const AGGREGATE_LIST_KEYS = Object.freeze([
  'bots', 'groups', 'items', 'chats', 'results', 'hits', 'roster', 'entries',
  'activity', 'work', 'works', 'automations', 'requests', 'accessRequests', 'suggestions', 'upNext',
  'projects', 'workspaces', 'tasks', 'adoptions', 'sessions', 'webhooks', 'claims',
]);

const WORK_PATH_CHECK_METHODS = Object.freeze(new Set([
  'bots.work.diff', 'bots.work.merge', 'bots.work.discard',
  'bots.taskDeck.work.diff', 'bots.taskDeck.work.merge', 'bots.taskDeck.work.discard',
]));

const WORK_MUTATE_PREFLIGHT_DIFF = Object.freeze(/** @type {Record<string, string>} */ ({
  'bots.work.merge': 'bots.work.diff',
  'bots.work.discard': 'bots.work.diff',
  'bots.taskDeck.work.merge': 'bots.taskDeck.work.diff',
  'bots.taskDeck.work.discard': 'bots.taskDeck.work.diff',
}));

const WORK_TARGET_PARAM_KEYS = Object.freeze([
  'dispatchId', 'taskId', 'childSessionId', 'executionId', 'itemUid', 'uid', 'reviewUid',
  'botId', 'id', 'repoPath', 'repoRoot', 'worktreePath', 'branchName', 'branch', 'baseRef', 'baseSha', 'targetRef',
]);

const ENTRY_BOT_ID_KEYS = Object.freeze([
  'botId', 'ownerBotId', 'assigneeBotId', 'fromBotId', 'toBotId', 'senderBotId',
  'actorBotId', 'authorBotId', 'createdByBotId', 'targetBotId',
]);

const ENTRY_BOT_LIST_KEYS = Object.freeze([
  'botIds', 'memberBotIds', 'participantBotIds', 'groupMemberBotIds',
]);

const BOT_DIR_PATH_KEYS = Object.freeze(new Set([
  'repoPath', 'worktreePath', 'repoRoot', 'cwd', 'workspacePath', 'rootPath', 'dir', 'directory', 'writableDirs', 'dirs',
]));

const BOT_FILE_PATH_KEYS = Object.freeze(new Set([
  'path', 'relPath', 'subDir', 'filePath', 'targetPath',
]));

const MAX_BOT_PARAM_WALK_DEPTH = 8;

/** @param {unknown} value @returns {string} */
function cleanBotStr(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return !trimmed || /[\0\r\n]/.test(trimmed) ? '' : trimmed;
}

/** @param {Set<string>} out @param {unknown} rawList */
function addCleanStringsToSet(out, rawList) {
  if (!Array.isArray(rawList)) return;
  for (const item of rawList) {
    const id = cleanBotStr(item);
    if (id) out.add(id);
  }
}

/** @param {unknown} raw @returns {Set<string> | null} */
function toOptionalStringSet(raw) {
  if (!raw) return null;
  if (raw instanceof Set) return raw;
  if (!Array.isArray(raw)) return null;
  /** @type {Set<string>} */
  const out = new Set();
  addCleanStringsToSet(out, raw);
  return out;
}

/** @param {Set<string>} out @param {unknown} members */
function addMemberBotIds(out, members) {
  if (!Array.isArray(members)) return;
  for (const member of members) {
    const id = typeof member === 'string'
      ? cleanBotStr(member)
      : (member && typeof member === 'object' ? cleanBotStr(/** @type {Record<string, unknown>} */ (member).botId ?? /** @type {Record<string, unknown>} */ (member).id) : '');
    if (id) out.add(id);
  }
}

/** @param {unknown} entry @param {boolean} [includeSelfId] @returns {string[]} */
function extractBotIdsFromEntry(entry, includeSelfId = false) {
  if (!entry || typeof entry !== 'object') return [];
  const rec = /** @type {Record<string, unknown>} */ (entry);
  /** @type {Set<string>} */
  const out = new Set();
  for (const key of ENTRY_BOT_ID_KEYS) {
    const val = cleanBotStr(rec[key]);
    if (val) out.add(val);
  }
  if (includeSelfId) {
    const selfId = cleanBotStr(rec.id);
    if (selfId) out.add(selfId);
  }
  if (cleanBotStr(rec.scope).toLowerCase() === 'bot') {
    const scopedBot = cleanBotStr(rec.scopeId);
    if (scopedBot) out.add(scopedBot);
  }
  if (isPlainObject(rec.actor)) {
    const actorBot = cleanBotStr(rec.actor.botId || (rec.actor.kind === 'bot' ? rec.actor.id : ''));
    if (actorBot) out.add(actorBot);
  }
  for (const listKey of ENTRY_BOT_LIST_KEYS) addCleanStringsToSet(out, rec[listKey]);
  addMemberBotIds(out, rec.members);
  return [...out];
}

/** @param {Set<string>} out @param {unknown} list */
function collectBotIdsFromArray(out, list) {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    for (const id of extractBotIdsFromEntry(entry, false)) out.add(id);
  }
}

/** @param {{ groupMemberBotIds?: unknown[], group?: unknown, payload?: unknown }} input @returns {string[]} */
function collectGroupBotIds(input) {
  /** @type {Set<string>} */
  const out = new Set();
  addCleanStringsToSet(out, input.groupMemberBotIds);
  for (const id of extractBotIdsFromEntry(input.group, false)) out.add(id);
  if (isPlainObject(input.payload)) {
    const p = input.payload;
    for (const id of extractBotIdsFromEntry(p, false)) out.add(id);
    if (isPlainObject(p.group)) for (const id of extractBotIdsFromEntry(p.group, false)) out.add(id);
    if (isPlainObject(p.bot)) for (const id of extractBotIdsFromEntry(p.bot, true)) out.add(id);
    if (isPlainObject(p.item)) {
      for (const id of extractBotIdsFromEntry(p.item, false)) out.add(id);
      if (isPlainObject(p.item.group)) for (const id of extractBotIdsFromEntry(p.item.group, false)) out.add(id);
    }
    collectBotIdsFromArray(out, p.events);
    collectBotIdsFromArray(out, p.reviews);
  }
  return [...out];
}

/** @param {unknown} obj @returns {string} */
function extractGroupIdFromObject(obj) {
  if (!isPlainObject(obj)) return '';
  const direct = cleanBotStr(obj.groupId);
  if (direct) return direct;
  return cleanBotStr(obj.scope).toLowerCase() === 'team' ? cleanBotStr(obj.scopeId) : '';
}

/** @param {{ payload?: unknown }} input @returns {string[]} */
function collectReferencedGroupIds(input) {
  /** @type {Set<string>} */
  const out = new Set();
  if (!isPlainObject(input?.payload)) return [];
  const p = input.payload;
  const add = (/** @type {string} */ id) => { if (id) out.add(id); };
  add(extractGroupIdFromObject(p));
  if (isPlainObject(p.group)) add(cleanBotStr(p.group.groupId ?? p.group.id));
  if (isPlainObject(p.item)) {
    add(extractGroupIdFromObject(p.item));
    if (isPlainObject(p.item.group)) add(cleanBotStr(p.item.group.groupId ?? p.item.group.id));
  }
  if (Array.isArray(p.events)) {
    for (const ev of p.events) add(extractGroupIdFromObject(ev));
  }
  return [...out];
}

/**
 * True when a bot RPC payload may contain group-scoped references that require authoritative
 * `bots.groups.list` classification whenever excluded bots exist.
 * @param {string} botMethod
 * @param {unknown} payload
 * @returns {boolean}
 */
function payloadNeedsGroupClassification(botMethod, payload) {
  if (botMethod === 'bots.memory.search') return true;
  if (collectReferencedGroupIds({ payload }).length > 0) return true;
  if (!isPlainObject(payload)) return false;
  for (const key of ['items', 'results', 'hits']) {
    const arr = payload[key];
    if (!Array.isArray(arr)) continue;
    for (const row of arr) {
      if (extractGroupIdFromObject(row) || (isPlainObject(row) && extractGroupIdFromObject(row.item))) return true;
    }
  }
  return false;
}

/** @param {string} groupId @param {{ botIds: Set<string> }} idx @param {{ excluded: Set<string> | null, allowed: Set<string> | null }} groupFilter @returns {boolean} */
function isGroupIdExcluded(groupId, idx, groupFilter) {
  if (!groupId) return false;
  if (groupFilter.excluded?.has(groupId)) return true;
  return Boolean(idx.botIds.size > 0 && groupFilter.allowed && !groupFilter.allowed.has(groupId));
}

/**
 * @param {{ state: any, sessionIds: Set<string>, workspaceIds: Set<string>, platform: NodeJS.Platform }} idx
 * @param {Record<string, unknown>} rec
 * @param {(state: any, targetPath: unknown, opts: { platform: NodeJS.Platform }) => boolean} isPathExcludedFn
 * @returns {boolean}
 */
function isResourceFieldsExcluded(idx, rec, isPathExcludedFn) {
  const sid = cleanBotStr(rec.sessionId ?? rec.chatId ?? rec.childSessionId);
  if (sid && idx.sessionIds.has(sid)) return true;
  const wid = cleanBotStr(rec.workspaceId ?? (typeof rec.kind === 'string' && (rec.kind === 'workspace' || rec.kind === 'project') ? rec.id : ''));
  if (wid && idx.workspaceIds.has(wid)) return true;
  const cwd = cleanBotStr(rec.cwd ?? rec.workspacePath ?? rec.repoPath ?? rec.worktreePath ?? rec.repoRoot);
  if (cwd && isPathExcludedFn(idx.state, cwd, { platform: idx.platform })) return true;
  const rawPath = cleanBotStr(rec.path);
  return Boolean(rawPath && isAbsoluteLikePath(rawPath) && isPathExcludedFn(idx.state, rawPath, { platform: idx.platform }));
}

/**
 * @param {{ state: any, botIds: Set<string>, sessionIds: Set<string>, workspaceIds: Set<string>, platform: NodeJS.Platform }} idx
 * @param {unknown} entry
 * @param {string} method
 * @param {{ excluded: Set<string> | null, allowed: Set<string> | null }} groupFilter
 * @param {(state: any, targetPath: unknown, opts: { platform: NodeJS.Platform }) => boolean} isPathExcludedFn
 * @returns {boolean}
 */
function shouldStripAggregateEntry(idx, entry, method, groupFilter, isPathExcludedFn) {
  if (!entry || typeof entry !== 'object') return false;
  const includeSelfId = method === 'bots.list' || method === 'bots.roster';
  if (extractBotIdsFromEntry(entry, includeSelfId).some((id) => idx.botIds.has(id))) return true;
  const rec = /** @type {Record<string, unknown>} */ (entry);
  if (method === 'bots.projects.list' && idx.workspaceIds.has(cleanBotStr(rec.id))) return true;
  if (isPlainObject(rec.item) && extractBotIdsFromEntry(rec.item, false).some((id) => idx.botIds.has(id))) return true;
  const gid = extractGroupIdFromObject(rec) || (isPlainObject(rec.item) ? extractGroupIdFromObject(rec.item) : '');
  if (gid) {
    if (isGroupIdExcluded(gid, idx, groupFilter)) return true;
    if (cleanBotStr(rec.scope).toLowerCase() === 'team' && idx.botIds.size > 0 && !groupFilter.allowed?.has(gid)) return true;
  }
  return isResourceFieldsExcluded(idx, rec, isPathExcludedFn)
    || (isPlainObject(rec.item) && isResourceFieldsExcluded(idx, rec.item, isPathExcludedFn));
}

/**
 * @param {{ state: any, botIds: Set<string>, sessionIds: Set<string>, workspaceIds: Set<string>, platform: NodeJS.Platform }} idx
 * @param {unknown} payload
 * @param {string} method
 * @param {{ excluded: Set<string> | null, allowed: Set<string> | null }} groupFilter
 * @param {(state: any, targetPath: unknown, opts: { platform: NodeJS.Platform }) => boolean} isPathExcludedFn
 */
function stripExcludedFromPayload(idx, payload, method, groupFilter, isPathExcludedFn) {
  if (Array.isArray(payload)) {
    const kept = payload.filter((entry) => !shouldStripAggregateEntry(idx, entry, method, groupFilter, isPathExcludedFn));
    return { payload: kept, strippedCount: payload.length - kept.length };
  }
  if (!isPlainObject(payload)) return { payload, strippedCount: 0 };
  let strippedCount = 0;
  /** @type {Record<string, unknown>} */
  const next = { ...payload };
  for (const key of AGGREGATE_LIST_KEYS) {
    const arr = next[key];
    if (!Array.isArray(arr)) continue;
    const kept = arr.filter((entry) => !shouldStripAggregateEntry(idx, entry, method, groupFilter, isPathExcludedFn));
    strippedCount += arr.length - kept.length;
    next[key] = kept;
  }
  if (method === 'bots.connectors.routes' && isPlainObject(next.routes)) {
    /** @type {Record<string, unknown>} */
    const keptRoutes = {};
    for (const [routeKey, routeVal] of Object.entries(next.routes)) {
      if (shouldStripAggregateEntry(idx, routeVal, method, groupFilter, isPathExcludedFn)) strippedCount += 1;
      else keptRoutes[routeKey] = routeVal;
    }
    next.routes = keptRoutes;
  }
  return { payload: next, strippedCount };
}

/** @param {unknown} payload @param {string[]} hitExcludedBots @param {string} excludedCode */
function redactTeamMemoryPayload(payload, hitExcludedBots, excludedCode) {
  const strippedCount = Math.max(1, hitExcludedBots.length);
  if (typeof payload === 'string') return { allowed: true, payload: '', strippedCount };
  if (Array.isArray(payload)) return { allowed: true, payload: [], strippedCount };
  if (isPlainObject(payload)) {
    /** @type {Record<string, unknown>} */
    const redacted = { content: '', lines: [] };
    if (payload.groupId !== undefined) redacted.groupId = payload.groupId;
    if (payload.id !== undefined) redacted.id = payload.id;
    if (typeof payload.ok === 'boolean') redacted.ok = payload.ok;
    for (const listKey of ['entries', 'chunks', 'results', 'hits', 'items']) {
      if (Array.isArray(payload[listKey])) redacted[listKey] = [];
    }
    return { allowed: true, payload: redacted, strippedCount };
  }
  return {
    allowed: false, code: excludedCode, reason: 'mixed-group-contains-excluded-bot',
    excludedBotIds: hitExcludedBots, payload: null, strippedCount,
  };
}

/** @param {string} code @param {string} reason @param {string[]} [excludedBotIds] */
function makeDeniedFilterResult(code, reason, excludedBotIds) {
  return {
    allowed: false,
    code,
    reason,
    ...(excludedBotIds ? { excludedBotIds } : {}),
    payload: null,
    strippedCount: 0,
  };
}

/**
 * @param {{ state: any, botIds: Set<string>, sessionIds: Set<string>, workspaceIds: Set<string>, platform: NodeJS.Platform }} idx
 * @param {{ groupMemberBotIds?: string[], excludedGroupIds?: Iterable<string>, allowedGroupIds?: Iterable<string>, group?: Record<string, unknown>, payload?: unknown }} input
 * @param {(state: any, targetPath: unknown, opts: { platform: NodeJS.Platform }) => boolean} isPathExcludedFn
 */
function inspectBotExclusionHits(idx, input, isPathExcludedFn) {
  const groupFilter = {
    excluded: toOptionalStringSet(input?.excludedGroupIds),
    allowed: toOptionalStringSet(input?.allowedGroupIds),
  };
  const hitExcludedBots = collectGroupBotIds(input || {}).filter((id) => idx.botIds.has(id));
  const hitExcludedGroup = collectReferencedGroupIds(input || {}).some((gid) => isGroupIdExcluded(gid, idx, groupFilter));
  const nestedExcluded = isPlainObject(input?.payload) && isPlainObject(input.payload.item)
    && isResourceFieldsExcluded(idx, input.payload.item, isPathExcludedFn);
  return { groupFilter, hitExcludedBots, hitExcludedGroup, hitExcluded: hitExcludedBots.length > 0 || hitExcludedGroup, nestedExcluded };
}

/**
 * Evaluate mixed-group blocking, team-memory redaction, and aggregate stripping against a resolved exclusions index.
 * @param {{ state: any, botIds: Set<string>, sessionIds: Set<string>, workspaceIds: Set<string>, platform: NodeJS.Platform }} idx
 * @param {{ method: string, groupMemberBotIds?: string[], excludedGroupIds?: Iterable<string>, allowedGroupIds?: Iterable<string>, group?: Record<string, unknown>, payload?: unknown }} input
 * @param {{ excludedCode: string, isPathExcludedFn: (state: any, targetPath: unknown, opts: { platform: NodeJS.Platform }) => boolean }} deps
 * @returns {{ allowed: boolean, code?: string, reason?: string, excludedBotIds?: string[], payload: unknown, strippedCount: number }}
 */
function evaluateBotExclusionFilter(idx, input, deps) {
  const { excludedCode, isPathExcludedFn } = deps;
  const method = cleanBotStr(input?.method);
  if (idx.state.corrupt) return makeDeniedFilterResult(excludedCode, 'exclusions-corrupt');
  const { groupFilter, hitExcludedBots, hitExcludedGroup, hitExcluded, nestedExcluded } = inspectBotExclusionHits(idx, input || {}, isPathExcludedFn);
  const payload = input?.payload;
  if (MIXED_GROUP_BLOCKED_METHODS.has(method)) {
    return hitExcluded
      ? makeDeniedFilterResult(excludedCode, 'mixed-group-contains-excluded-bot', hitExcludedBots)
      : { allowed: true, payload, strippedCount: 0 };
  }
  if (TEAM_MEMORY_READ_METHODS.has(method) && hitExcluded) {
    return redactTeamMemoryPayload(payload, hitExcludedBots, excludedCode);
  }
  if (method === 'bots.memory.search' && hitExcluded) {
    return makeDeniedFilterResult(excludedCode, 'mixed-group-contains-excluded-bot', hitExcludedBots);
  }
  if (AGGREGATE_BOT_FILTER_METHODS.has(method)) {
    const stripped = stripExcludedFromPayload(idx, payload, method, groupFilter, isPathExcludedFn);
    return { allowed: true, payload: stripped.payload, strippedCount: stripped.strippedCount };
  }
  if (hitExcluded || nestedExcluded) {
    return makeDeniedFilterResult(excludedCode, hitExcludedGroup ? 'mixed-group-contains-excluded-bot' : 'excluded-bot', hitExcludedBots);
  }
  return { allowed: true, payload, strippedCount: 0 };
}

/** @param {any} group @returns {string[]} */
function extractGroupMemberIds(group) {
  if (Array.isArray(group?.memberBotIds)) return group.memberBotIds.map(cleanBotStr).filter(Boolean);
  if (Array.isArray(group?.botIds)) return group.botIds.map(cleanBotStr).filter(Boolean);
  if (Array.isArray(group?.members)) {
    return group.members.map((/** @type {any} */ m) => (typeof m === 'string' ? cleanBotStr(m) : cleanBotStr(m?.botId || m?.id))).filter(Boolean);
  }
  return [];
}

/** @param {string} botMethod @param {Record<string, any>} botParams @returns {string} */
function extractTargetGroupId(botMethod, botParams) {
  if (botMethod === 'bots.memory.search') {
    const scope = cleanBotStr(botParams.scope).toLowerCase();
    return cleanBotStr(botParams.groupId || (scope === 'team' ? botParams.scopeId : ''));
  }
  const isGroupMethod = botMethod.startsWith('bots.groups.') || botMethod.startsWith('bots.memory.team');
  return cleanBotStr(botParams.groupId || (isGroupMethod ? botParams.id : ''));
}

/** @param {Array<{ kind: 'dir' | 'file', key: string, value: string }>} out @param {'dir' | 'file'} kind @param {string} key @param {unknown} val @param {number} depth */
function collectTypedBotPathField(out, kind, key, val, depth) {
  if (typeof val === 'string' && val.trim()) {
    out.push({ kind, key, value: val.trim() });
    return;
  }
  if (!Array.isArray(val)) {
    if (val && typeof val === 'object') collectBotPathFields(val, out, depth + 1);
    return;
  }
  for (const entry of val) {
    if (typeof entry === 'string' && entry.trim()) out.push({ kind, key, value: entry.trim() });
    else if (entry && typeof entry === 'object') collectBotPathFields(entry, out, depth + 1);
  }
}

/**
 * Recursively collect directory and file path fields from bot RPC params (bounded depth).
 * @param {unknown} value
 * @param {Array<{ kind: 'dir' | 'file', key: string, value: string }>} [out]
 * @param {number} [depth]
 * @returns {Array<{ kind: 'dir' | 'file', key: string, value: string }>}
 */
function collectBotPathFields(value, out = [], depth = 0) {
  if (depth > MAX_BOT_PARAM_WALK_DEPTH || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectBotPathFields(item, out, depth + 1);
    return out;
  }
  for (const [key, val] of Object.entries(value)) {
    const kind = BOT_DIR_PATH_KEYS.has(key) ? 'dir' : (BOT_FILE_PATH_KEYS.has(key) ? 'file' : null);
    if (kind) collectTypedBotPathField(out, kind, key, val, depth);
    else if (val && typeof val === 'object') collectBotPathFields(val, out, depth + 1);
  }
  return out;
}

/** @param {string} botMethod @returns {boolean} */
function isGroupScopedBotMethod(botMethod) {
  return botMethod.startsWith('bots.groups.') || botMethod.startsWith('bots.memory.team');
}

/** @param {string} raw @returns {boolean} */
function isAbsoluteLikePath(raw) {
  return path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
}

/**
 * Create the fail-closed `host.dshBots.{read,mutate}` RPC handler enforcing allowlists,
 * authoritative group membership lookup (never trusting caller-supplied `groupMemberBotIds`),
 * workspace-authority + exclusion + secret-file validation on repo/worktree/file paths,
 * and post-response nested-owner / mixed-group / search-hit filtering.
 * @param {{
 *   excludedCode: string,
 *   getAuthority: () => any,
 *   assertNotSensitiveSecretPath: (candidatePath: string | null | undefined, label?: string) => void,
 *   requireHarnessConnection: (ctx: any) => { origin: string, cookie: string, fetchImpl: typeof fetch },
 * }} deps
 */
function createDshBotsRpcHandler(deps) {
  const { excludedCode, getAuthority, assertNotSensitiveSecretPath, requireHarnessConnection } = deps;

  /** @param {string} botMethod @param {boolean} isMutate */
  function assertDshBotsMethodAllowed(botMethod, isMutate) {
    if (!botMethod || DSH_BOTS_BLOCKED_METHODS.has(botMethod)) {
      throw createCloudError('DSH_BOTS_METHOD_FORBIDDEN', `Bot RPC method is blocked for remote peers: ${botMethod || '(empty)'}`);
    }
    const allowed = isMutate ? isAllowedDshBotsMutateMethod(botMethod) : isAllowedDshBotsReadMethod(botMethod);
    if (!allowed) {
      throw createCloudError('DSH_BOTS_METHOD_FORBIDDEN', `Bot RPC method not permitted for host.dshBots.${isMutate ? 'mutate' : 'read'}: ${botMethod}`);
    }
  }

  /** @param {any} store @param {string} rawPath @param {string} label */
  function assertAuthorizedBotDirPath(store, rawPath, label) {
    const cleaned = cleanBotStr(rawPath);
    if (!cleaned) return;
    assertNotSensitiveSecretPath(cleaned, label);
    if (store?.isPathExcluded?.(cleaned)) {
      throw createCloudError(excludedCode, `${label} is excluded (local-only): ${cleaned}`);
    }
    const authorized = getAuthority?.()?.resolveAuthorizedCwd?.(cleaned);
    if (!authorized) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', `${label} is outside workspace-authority`);
    }
    assertNotSensitiveSecretPath(authorized, label);
    if (store?.isPathExcluded?.(authorized)) {
      throw createCloudError(excludedCode, `${label} is excluded (local-only): ${cleaned}`);
    }
  }

  /** @param {any} store @param {string} rawPath @param {string} label */
  function assertAuthorizedBotFilePath(store, rawPath, label) {
    const cleaned = cleanBotStr(rawPath);
    if (!cleaned) return;
    assertNotSensitiveSecretPath(cleaned, label);
    if (!isAbsoluteLikePath(cleaned)) return;
    if (store?.isPathExcluded?.(cleaned)) {
      throw createCloudError(excludedCode, `${label} is excluded (local-only): ${cleaned}`);
    }
    const authority = getAuthority?.();
    const parentDir = path.dirname(cleaned);
    const allowed = authority?.resolveAuthorizedCwd?.(cleaned)
      || (parentDir ? authority?.resolveInside?.(parentDir, path.basename(cleaned)) : null);
    if (!allowed) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', `${label} is outside workspace-authority`);
    }
    assertNotSensitiveSecretPath(allowed, label);
    if (store?.isPathExcluded?.(allowed)) {
      throw createCloudError(excludedCode, `${label} is excluded (local-only): ${cleaned}`);
    }
  }

  /** @param {any} ctx @param {any} store @param {string} botMethod @param {Record<string, any>} botParams */
  function assertDshBotsParamsAllowed(ctx, store, botMethod, botParams) {
    for (const field of collectBotPathFields(botParams)) {
      if (field.kind === 'dir') assertAuthorizedBotDirPath(store, field.value, `Bot ${field.key}`);
      else assertAuthorizedBotFilePath(store, field.value, `Bot file ${field.key}`);
    }
    const scopedBotId = botMethod === 'bots.memory.search' && cleanBotStr(botParams.scope).toLowerCase() === 'bot'
      ? cleanBotStr(botParams.scopeId) : '';
    const directBotId = cleanBotStr(botParams.botId || scopedBotId || (isGroupScopedBotMethod(botMethod) ? '' : botParams.id));
    if (directBotId && store?.isBotExcluded?.(directBotId)) {
      throw createCloudError(excludedCode, `Bot is excluded (local-only): ${directBotId}`);
    }
    const refSessionId = cleanBotStr(botParams.sessionId || botParams.chatId);
    if (!refSessionId || !store?.isSessionExcluded) return;
    const sessCtx = ctx.resolveSessionContext?.(refSessionId) || { sessionId: refSessionId };
    if (store.isSessionExcluded({ ...sessCtx, resolveParentSession: ctx.resolveParentSession })) {
      throw createCloudError(excludedCode, `Bot session is excluded (local-only): ${refSessionId}`);
    }
  }

  /** @param {{ origin: string, cookie: string, fetchImpl: typeof fetch }} harness @returns {Promise<any[]>} */
  async function fetchAuthoritativeGroups(harness) {
    let groupsRes;
    try {
      groupsRes = await forwardDshBotsRpc({ ...harness, payload: { method: 'bots.groups.list', params: {} }, accessMode: 'read' });
    } catch (err) {
      throw createCloudError(excludedCode, `Failed to verify bot group membership fail-closed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!groupsRes?.ok) {
      throw createCloudError(excludedCode, 'Failed to verify bot group membership fail-closed');
    }
    const rawVal = /** @type {any} */ (groupsRes.value);
    if (Array.isArray(rawVal)) return rawVal;
    if (Array.isArray(rawVal?.groups)) return rawVal.groups;
    throw createCloudError(excludedCode, 'Invalid bots.groups.list response; failing closed');
  }

  /** @param {any} store @param {any[]} groupsArr */
  function classifyAuthoritativeGroups(store, groupsArr) {
    /** @type {Set<string>} */
    const allowedGroupIds = new Set();
    /** @type {Set<string>} */
    const excludedGroupIds = new Set();
    /** @type {Map<string, any>} */
    const groupsById = new Map();
    for (const g of groupsArr) {
      const gid = cleanBotStr(g?.id || g?.groupId);
      if (!gid) continue;
      groupsById.set(gid, g);
      if (extractGroupMemberIds(g).some((id) => store.isBotExcluded(id))) excludedGroupIds.add(gid);
      else allowedGroupIds.add(gid);
    }
    return { allowedGroupIds, excludedGroupIds, groupsById };
  }

  /** @param {any} store @param {{ origin: string, cookie: string, fetchImpl: typeof fetch }} harness @param {string} botMethod @param {string} groupId @param {Record<string, any>} botParams */
  async function lookupGroupMembersChecked(store, harness, botMethod, groupId, botParams) {
    const groupsArr = await fetchAuthoritativeGroups(harness);
    const groupInfo = classifyAuthoritativeGroups(store, groupsArr);
    const matched = groupInfo.groupsById.get(groupId);
    if (!matched) {
      throw createCloudError(excludedCode, `Bot group cannot be verified fail-closed: ${groupId}`);
    }
    const preCheck = store.filterMixedGroupOrAggregate({
      method: botMethod,
      group: matched,
      excludedGroupIds: groupInfo.excludedGroupIds,
      allowedGroupIds: groupInfo.allowedGroupIds,
      payload: botParams,
    });
    if (!preCheck.allowed) throw createCloudError(preCheck.code || excludedCode, preCheck.reason || 'Group contains an excluded local-only bot');
    return { memberIds: extractGroupMemberIds(matched), groupInfo };
  }

  /** @param {any} store @param {{ origin: string, cookie: string, fetchImpl: typeof fetch }} harness @param {string} botMethod @param {Record<string, any>} botParams */
  async function resolveCheckedGroupMembers(store, harness, botMethod, botParams) {
    const callerMemberIds = Array.isArray(botParams.groupMemberBotIds)
      ? botParams.groupMemberBotIds.map(cleanBotStr).filter(Boolean)
      : [];
    const groupId = extractTargetGroupId(botMethod, botParams);
    /** @type {string[]} */
    let authoritativeIds = [];
    /** @type {ReturnType<typeof classifyAuthoritativeGroups> | null} */
    let groupInfo = null;
    if (store && MIXED_GROUP_PRECHECK_METHODS.has(botMethod) && groupId) {
      const lookedUp = await lookupGroupMembersChecked(store, harness, botMethod, groupId, botParams);
      authoritativeIds = lookedUp.memberIds;
      groupInfo = lookedUp.groupInfo;
    }
    const memberIds = Array.from(new Set([...authoritativeIds, ...callerMemberIds]));
    if (store) {
      const pre = store.filterMixedGroupOrAggregate({
        method: botMethod,
        groupMemberBotIds: memberIds,
        ...(groupInfo ? { excludedGroupIds: groupInfo.excludedGroupIds, allowedGroupIds: groupInfo.allowedGroupIds } : {}),
        payload: botParams,
      });
      if (!pre.allowed) throw createCloudError(pre.code || excludedCode, pre.reason || 'Excluded local-only bot');
    }
    return { memberIds, groupInfo };
  }

  /** @param {any} store @param {string} botMethod @param {unknown} value */
  function assertWorkDiffResponsePaths(store, botMethod, value) {
    if (!WORK_PATH_CHECK_METHODS.has(botMethod) || !isPlainObject(value)) return;
    for (const key of ['repoPath', 'worktreePath', 'repoRoot']) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        assertAuthorizedBotDirPath(store, value[key], `Bot diff ${key}`);
      }
    }
    if (isPlainObject(value.cleanup)) {
      for (const key of ['repoPath', 'worktreePath', 'repoRoot']) {
        if (typeof value.cleanup[key] === 'string' && value.cleanup[key].trim()) {
          assertAuthorizedBotDirPath(store, value.cleanup[key], `Bot cleanup ${key}`);
        }
      }
    }
  }

  /** @param {Record<string, any>} botParams @returns {Record<string, any>} */
  function pickWorkTargetParams(botParams) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of WORK_TARGET_PARAM_KEYS) {
      if (botParams[key] !== undefined) out[key] = botParams[key];
    }
    return out;
  }

  /** @param {any} store @param {{ origin: string, cookie: string, fetchImpl: typeof fetch }} harness @param {string} botMethod @param {Record<string, any>} botParams */
  async function preflightWorkTarget(store, harness, botMethod, botParams) {
    const diffMethod = WORK_MUTATE_PREFLIGHT_DIFF[botMethod];
    if (!diffMethod) return;
    let diffRes;
    try {
      diffRes = await forwardDshBotsRpc({
        ...harness,
        payload: { method: diffMethod, params: pickWorkTargetParams(botParams) },
        accessMode: 'read',
      });
    } catch (err) {
      throw createCloudError(excludedCode, `Failed to verify work target fail-closed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!diffRes?.ok) {
      throw createCloudError(excludedCode, 'Failed to verify work target fail-closed');
    }
    assertWorkDiffResponsePaths(store, diffMethod, diffRes.value);
    if (!store) return;
    const groupInfo = await resolvePostGroupInfo(store, harness, diffMethod, diffRes.value, null);
    const check = store.filterMixedGroupOrAggregate({
      method: diffMethod,
      ...(groupInfo ? { excludedGroupIds: groupInfo.excludedGroupIds, allowedGroupIds: groupInfo.allowedGroupIds } : {}),
      payload: diffRes.value,
    });
    if (!check.allowed) throw createCloudError(check.code || excludedCode, check.reason || 'Excluded local-only bot');
  }

  /** @param {any} store @param {{ origin: string, cookie: string, fetchImpl: typeof fetch }} harness @param {string} botMethod @param {unknown} value @param {ReturnType<typeof classifyAuthoritativeGroups> | null} existing */
  async function resolvePostGroupInfo(store, harness, botMethod, value, existing) {
    if (existing || store.load().excludedBotIds.length === 0 || !payloadNeedsGroupClassification(botMethod, value)) {
      return existing;
    }
    try {
      return classifyAuthoritativeGroups(store, await fetchAuthoritativeGroups(harness));
    } catch {
      return { allowedGroupIds: new Set(), excludedGroupIds: new Set(), groupsById: new Map() };
    }
  }

  /** @param {any} ctx @param {string} botMethod @param {Record<string, any>} botParams @param {boolean} isMutate */
  return async function handleDshBotsRpc(ctx, botMethod, botParams, isMutate) {
    assertDshBotsMethodAllowed(botMethod, isMutate);
    const store = ctx.exclusionsStore;
    if (store?.isCorrupt?.()) throw createCloudError(excludedCode, 'Exclusions store corrupt');
    assertDshBotsParamsAllowed(ctx, store, botMethod, botParams);
    const harness = requireHarnessConnection(ctx);
    const checked = await resolveCheckedGroupMembers(store, harness, botMethod, botParams);
    await preflightWorkTarget(store, harness, botMethod, botParams);
    const forwarded = await forwardDshBotsRpc({
      ...harness, payload: { method: botMethod, params: botParams }, accessMode: isMutate ? 'mutate' : 'read',
    });
    if (!forwarded.ok) {
      const errObj = /** @type {any} */ (forwarded.error);
      throw createCloudError(cleanBotStr(errObj?.code) || 'DSH_BOTS_RPC_FAILED', cleanBotStr(errObj?.message) || 'dshBots RPC failed');
    }
    assertWorkDiffResponsePaths(store, botMethod, forwarded.value);
    if (!store) return forwarded.value;
    const groupInfo = await resolvePostGroupInfo(store, harness, botMethod, forwarded.value, checked.groupInfo);
    const post = store.filterMixedGroupOrAggregate({
      method: botMethod,
      groupMemberBotIds: checked.memberIds,
      ...(groupInfo ? { excludedGroupIds: groupInfo.excludedGroupIds, allowedGroupIds: groupInfo.allowedGroupIds } : {}),
      payload: forwarded.value,
    });
    if (!post.allowed) throw createCloudError(post.code || excludedCode, post.reason || 'Excluded local-only bot');
    return post.payload;
  };
}

module.exports = {
  createDshBotsRpcHandler,
  evaluateBotExclusionFilter,
};
