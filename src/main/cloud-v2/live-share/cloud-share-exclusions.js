'use strict';

/**
 * Source-side fail-closed hard exclusions store (`userData/cloud-share-exclusions.json`)
 * for Wisle Online-Only Live Federation ("设为仅本地").
 */

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { logicalRealpathSync } = require('../../logical-realpath');
const { identityKey } = require('../../workspace-authority');
const {
  assertRegularWriteTarget,
  createCloudError,
  errorCodeOf,
  isPlainObject,
  readFileNoFollowSync,
  statFileFingerprintSync,
} = require('../../crypto-envelope');
const { evaluateBotExclusionFilter } = require('./cloud-share-bot-filter');

const EXCLUSIONS_FILENAME = 'cloud-share-exclusions.json';
const EXCLUDED_LOCAL_ONLY_CODE = 'EXCLUDED_LOCAL_ONLY';
const MAX_ANCESTOR_DEPTH = 64;
const MAX_DANGLING_LINK_HOPS = 8;

/** @typedef {{ corrupt: boolean, error: unknown, version: number, excludedWorkspaceIds: string[], excludedWorkspaceRealpaths: string[], excludedBotIds: string[], excludedSessionIds: string[], updatedAtMs: number }} CloudShareExclusionsState */
/** @typedef {{ state: CloudShareExclusionsState, workspaceIds: Set<string>, realpathKeys: string[], botIds: Set<string>, sessionIds: Set<string>, platform: NodeJS.Platform }} ExclusionsMatcherIndex */

/** @param {unknown} value @returns {string} */
function optionalCleanString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return !trimmed || /[\0\r\n]/.test(trimmed) ? '' : trimmed;
}

/** @param {string} raw @returns {string} */
function stripWinExtendedPrefix(raw) {
  if (/^\\\\\?\\UNC\\/i.test(raw)) return `\\\\${raw.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:/.test(raw)) return raw.slice(4);
  return raw;
}

/** @param {string} rawPath @param {NodeJS.Platform} platform @returns {string} */
function resolveForPlatform(rawPath, platform) {
  if (platform === 'win32') return path.win32.resolve(stripWinExtendedPrefix(rawPath).replaceAll('/', '\\'));
  return platform === process.platform ? path.resolve(rawPath) : path.posix.resolve(rawPath);
}

/**
 * Resolve `logicalRealpathSync` of `absPath` or its deepest existing ancestor + tail.
 * @param {string} absPath
 * @returns {string}
 */
function resolveDeepestLogicalPath(absPath) {
  try {
    return logicalRealpathSync(absPath);
  } catch (err) {
    const code = errorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return absPath;
  }
  /** @type {string[]} */
  const tail = [];
  let node = absPath;
  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(node);
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(node);
        if (parent === node) return absPath;
        tail.unshift(path.basename(node));
        node = parent;
        continue;
      }
      return absPath;
    }
    if (stat.isSymbolicLink()) return absPath;
    try {
      const realAncestor = logicalRealpathSync(node);
      return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
    } catch {
      return absPath;
    }
  }
}

/**
 * Follow a dangling symlink so links pointing into excluded directories are caught.
 * @param {string} absPath
 * @returns {string | null}
 */
function resolveDanglingSymlinkTarget(absPath) {
  /** @type {string[]} */
  const tail = [];
  let node = absPath;
  for (let hop = 0; hop < MAX_DANGLING_LINK_HOPS; hop += 1) {
    let stat;
    try {
      stat = fs.lstatSync(node);
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(node);
        if (parent === node) return null;
        tail.unshift(path.basename(node));
        node = parent;
        continue;
      }
      return null;
    }
    if (!stat.isSymbolicLink()) return null;
    try {
      const joined = path.resolve(path.dirname(node), fs.readlinkSync(node));
      return resolveDeepestLogicalPath(tail.length > 0 ? path.join(joined, ...tail) : joined);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Normalize a path to its canonical `identityKey()` comparison key.
 * @param {unknown} rawPath
 * @param {{ platform?: NodeJS.Platform, resolveRealpath?: boolean }} [options]
 * @returns {string | null}
 */
function normalizeExclusionRealpath(rawPath, options = {}) {
  const cleaned = optionalCleanString(rawPath);
  if (!cleaned) return null;
  const platform = options.platform || process.platform;
  const resolved = resolveForPlatform(cleaned, platform);
  if (options.resolveRealpath === false || platform !== process.platform) {
    return identityKey(resolved, platform);
  }
  return identityKey(resolveDeepestLogicalPath(resolved), platform);
}

/** @param {string} targetPath @param {NodeJS.Platform} platform @returns {string[]} */
function collectCandidatePathKeys(targetPath, platform) {
  const cleaned = optionalCleanString(targetPath);
  if (!cleaned) return [];
  /** @type {Set<string>} */
  const keys = new Set();
  const resolved = resolveForPlatform(cleaned, platform);
  keys.add(identityKey(resolved, platform));
  if (platform !== process.platform) return [...keys];
  keys.add(identityKey(resolveDeepestLogicalPath(resolved), platform));
  try {
    keys.add(identityKey(fs.realpathSync.native(resolved), platform));
  } catch {
    // Missing or dangling node handled by deepest-ancestor and dangling-link paths.
  }
  const dangling = resolveDanglingSymlinkTarget(resolved);
  if (dangling) keys.add(identityKey(dangling, platform));
  return [...keys];
}

/** @param {string} excludedKey @param {string} targetKey @param {NodeJS.Platform} platform @returns {boolean} */
function isKeyInsideExcluded(excludedKey, targetKey, platform) {
  if (!excludedKey || !targetKey) return false;
  if (targetKey === excludedKey) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  return excludedKey.endsWith(sep) ? targetKey.startsWith(excludedKey) : targetKey.startsWith(`${excludedKey}${sep}`);
}

/** @param {unknown} raw @param {string} fieldName @returns {{ ok: true, items: string[] } | { ok: false, error: Error }} */
function parseStrictStringArray(raw, fieldName) {
  if (!Array.isArray(raw)) {
    return { ok: false, error: createCloudError('EXCLUSIONS_CORRUPT', `${fieldName} must be an array of strings`) };
  }
  /** @type {string[]} */
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || /[\0\r\n]/.test(item)) {
      return { ok: false, error: createCloudError('EXCLUSIONS_CORRUPT', `${fieldName} contains an invalid entry`) };
    }
    const trimmed = item.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return { ok: true, items: out };
}

/** @returns {CloudShareExclusionsState} */
function emptyExclusionsState() {
  return {
    corrupt: false, error: null, version: 1,
    excludedWorkspaceIds: [], excludedWorkspaceRealpaths: [],
    excludedBotIds: [], excludedSessionIds: [], updatedAtMs: 0,
  };
}

/** @param {unknown} error @returns {CloudShareExclusionsState} */
function corruptExclusionsState(error) {
  return { ...emptyExclusionsState(), corrupt: true, error };
}

/** @param {CloudShareExclusionsState} state @returns {CloudShareExclusionsState} */
function cloneExclusionsState(state) {
  return {
    corrupt: state.corrupt, error: state.error, version: state.version,
    excludedWorkspaceIds: state.excludedWorkspaceIds.slice(), excludedWorkspaceRealpaths: state.excludedWorkspaceRealpaths.slice(),
    excludedBotIds: state.excludedBotIds.slice(), excludedSessionIds: state.excludedSessionIds.slice(), updatedAtMs: state.updatedAtMs,
  };
}

/** @param {string} jsonText @returns {CloudShareExclusionsState} */
function parseExclusionsJson(jsonText) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    return corruptExclusionsState(createCloudError('EXCLUSIONS_CORRUPT', 'Invalid JSON in cloud-share-exclusions.json', { cause: error }));
  }
  if (!isPlainObject(parsed) || parsed.version !== 1) {
    return corruptExclusionsState(createCloudError('EXCLUSIONS_CORRUPT', 'Invalid schema or version in cloud-share-exclusions.json'));
  }
  const wsIds = parseStrictStringArray(parsed.excludedWorkspaceIds, 'excludedWorkspaceIds');
  if (!wsIds.ok) return corruptExclusionsState(wsIds.error);
  const wsPaths = parseStrictStringArray(parsed.excludedWorkspaceRealpaths, 'excludedWorkspaceRealpaths');
  if (!wsPaths.ok) return corruptExclusionsState(wsPaths.error);
  const botIds = parseStrictStringArray(parsed.excludedBotIds, 'excludedBotIds');
  if (!botIds.ok) return corruptExclusionsState(botIds.error);
  const sessIds = parseStrictStringArray(parsed.excludedSessionIds, 'excludedSessionIds');
  if (!sessIds.ok) return corruptExclusionsState(sessIds.error);
  if (
    parsed.updatedAtMs !== undefined
    && (typeof parsed.updatedAtMs !== 'number' || !Number.isFinite(parsed.updatedAtMs) || parsed.updatedAtMs < 0)
  ) {
    return corruptExclusionsState(createCloudError('EXCLUSIONS_CORRUPT', 'updatedAtMs must be a non-negative finite number'));
  }
  return {
    corrupt: false,
    error: null,
    version: 1,
    excludedWorkspaceIds: wsIds.items,
    excludedWorkspaceRealpaths: wsPaths.items,
    excludedBotIds: botIds.items,
    excludedSessionIds: sessIds.items,
    updatedAtMs: typeof parsed.updatedAtMs === 'number' ? Math.trunc(parsed.updatedAtMs) : 0,
  };
}

/** @param {CloudShareExclusionsState} state @param {NodeJS.Platform} platform @returns {ExclusionsMatcherIndex} */
function buildMatcherIndex(state, platform) {
  /** @type {Set<string>} */
  const realpathSet = new Set();
  for (const rawPath of state.excludedWorkspaceRealpaths) {
    for (const key of collectCandidatePathKeys(rawPath, platform)) realpathSet.add(key);
  }
  return {
    state,
    workspaceIds: new Set(state.excludedWorkspaceIds),
    realpathKeys: [...realpathSet],
    botIds: new Set(state.excludedBotIds),
    sessionIds: new Set(state.excludedSessionIds),
    platform,
  };
}

/** @param {any} storeOrState @param {{ platform?: NodeJS.Platform }} [options] @returns {ExclusionsMatcherIndex} */
function resolveMatcherIndex(storeOrState, options = {}) {
  if (storeOrState && typeof storeOrState._getMatcherIndex === 'function') {
    const idx = storeOrState._getMatcherIndex();
    return (!options.platform || options.platform === idx.platform)
      ? idx
      : buildMatcherIndex(idx.state, options.platform);
  }
  const platform = options.platform || process.platform;
  if (storeOrState && typeof storeOrState.load === 'function') {
    return buildMatcherIndex(storeOrState.load(), platform);
  }
  if (!isPlainObject(storeOrState)) {
    return buildMatcherIndex(corruptExclusionsState(createCloudError('EXCLUSIONS_CORRUPT', 'Missing exclusions state')), platform);
  }
  return buildMatcherIndex(/** @type {CloudShareExclusionsState} */ (storeOrState), platform);
}

/** @param {ExclusionsMatcherIndex} idx @returns {boolean} */
function hasAnyExclusions(idx) {
  return idx.workspaceIds.size > 0 || idx.realpathKeys.length > 0 || idx.botIds.size > 0 || idx.sessionIds.size > 0;
}

/**
 * True when `targetPath` (lexical, symlink-resolved, or dangling link target) hits an excluded workspace path.
 * Fails closed (`true`) on corrupt exclusions store.
 * @param {any} storeOrState
 * @param {unknown} targetPath
 * @param {{ platform?: NodeJS.Platform }} [options]
 * @returns {boolean}
 */
function isPathExcluded(storeOrState, targetPath, options = {}) {
  const idx = resolveMatcherIndex(storeOrState, options);
  if (idx.state.corrupt) return true;
  if (idx.realpathKeys.length === 0) return false;
  const cleaned = optionalCleanString(targetPath);
  if (!cleaned) return false;
  for (const candidateKey of collectCandidatePathKeys(cleaned, idx.platform)) {
    if (idx.realpathKeys.some((excludedKey) => isKeyInsideExcluded(excludedKey, candidateKey, idx.platform))) {
      return true;
    }
  }
  return false;
}

/**
 * True when a workspace matches `excludedWorkspaceIds` or `excludedWorkspaceRealpaths`.
 * @param {any} storeOrState
 * @param {{ workspaceId?: string, id?: string, path?: string, cwd?: string, workspacePath?: string } | null | undefined} workspace
 * @param {{ platform?: NodeJS.Platform }} [options]
 * @returns {boolean}
 */
function isWorkspaceExcluded(storeOrState, workspace, options = {}) {
  const idx = resolveMatcherIndex(storeOrState, options);
  if (idx.state.corrupt) return true;
  if (!workspace || typeof workspace !== 'object') return false;
  const wid = optionalCleanString(workspace.workspaceId ?? workspace.id);
  if (wid && idx.workspaceIds.has(wid)) return true;
  const wsPath = optionalCleanString(workspace.path ?? workspace.cwd ?? workspace.workspacePath);
  return Boolean(wsPath && isPathExcluded(idx.state, wsPath, { platform: idx.platform }));
}

/**
 * True when `botId` is excluded or exclusions store is corrupt (fail-closed).
 * @param {any} storeOrState
 * @param {unknown} botId
 * @returns {boolean}
 */
function isBotExcluded(storeOrState, botId) {
  const idx = resolveMatcherIndex(storeOrState);
  if (idx.state.corrupt) return true;
  const cleanId = optionalCleanString(botId);
  return Boolean(cleanId && idx.botIds.has(cleanId));
}

/** @param {ExclusionsMatcherIndex} idx @param {Record<string, unknown>} node @returns {boolean} */
function isSingleSessionNodeExcluded(idx, node) {
  const sid = optionalCleanString(node.sessionId ?? node.id);
  if (sid && idx.sessionIds.has(sid)) return true;
  const wid = optionalCleanString(node.workspaceId);
  if (wid && idx.workspaceIds.has(wid)) return true;
  const cwd = optionalCleanString(node.cwd ?? node.workspacePath ?? node.path);
  if (cwd && isPathExcluded(idx.state, cwd, { platform: idx.platform })) return true;
  const bid = optionalCleanString(node.botId);
  return Boolean(bid && idx.botIds.has(bid));
}

/**
 * Resolve next parent session node for recursive ancestor walking.
 * @param {ExclusionsMatcherIndex} idx
 * @param {string} parentId
 * @param {Set<string>} visited
 * @param {((parentSessionId: string) => Record<string, unknown> | null | undefined) | null} resolveParent
 * @returns {{ action: 'stop' } | { action: 'exclude' } | { action: 'next', node: Record<string, unknown> }}
 */
function resolveNextParentSession(idx, parentId, visited, resolveParent) {
  if (idx.sessionIds.has(parentId)) return { action: 'exclude' };
  if (visited.has(parentId)) return { action: 'stop' };
  if (!resolveParent) return { action: hasAnyExclusions(idx) ? 'exclude' : 'stop' };
  let parent;
  try {
    parent = resolveParent(parentId);
  } catch {
    return { action: 'exclude' };
  }
  if (!parent || typeof parent !== 'object') return { action: 'exclude' };
  const rec = /** @type {Record<string, unknown>} */ (parent);
  return {
    action: 'next',
    node: { ...rec, sessionId: optionalCleanString(rec.sessionId ?? rec.id) || parentId },
  };
}

/**
 * Walk the FULL recursive `parentSessionId` ancestor chain (with cycle & depth guards)
 * checking every ancestor's `sessionId`, `workspaceId`, `cwd`, and `botId` fail-closed.
 * @param {any} storeOrState
 * @param {{
 *   sessionId?: string, id?: string, workspaceId?: string, cwd?: string,
 *   workspacePath?: string, path?: string, botId?: string, parentSessionId?: string | null,
 *   resolveParentSession?: (parentSessionId: string) => Record<string, unknown> | null | undefined,
 * } | null | undefined} sessionCtx
 * @param {{ platform?: NodeJS.Platform, resolveParentSession?: (parentSessionId: string) => Record<string, unknown> | null | undefined }} [options]
 * @returns {boolean}
 */
function isSessionExcluded(storeOrState, sessionCtx, options = {}) {
  const idx = resolveMatcherIndex(storeOrState, options);
  if (idx.state.corrupt || !sessionCtx || typeof sessionCtx !== 'object') return true;
  const resolveParent = typeof sessionCtx.resolveParentSession === 'function'
    ? sessionCtx.resolveParentSession
    : (typeof options.resolveParentSession === 'function' ? options.resolveParentSession : null);

  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Record<string, unknown>} */
  let current = /** @type {Record<string, unknown>} */ (sessionCtx);
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    const sid = optionalCleanString(current.sessionId ?? current.id);
    if (sid) {
      if (visited.has(sid)) return false;
      visited.add(sid);
    }
    if (isSingleSessionNodeExcluded(idx, current)) return true;
    const parentId = optionalCleanString(current.parentSessionId);
    if (!parentId) return false;
    const step = resolveNextParentSession(idx, parentId, visited, resolveParent);
    if (step.action === 'exclude') return true;
    if (step.action === 'stop') return false;
    current = step.node;
  }
  return true;
}

/**
 * Reject mixed groups containing any excluded bot on read/messages/items/send/approvePlan/newThread/stop/rename/teamWrite;
 * strip excluded bots & mixed groups from list and cross-Bot aggregate responses.
 * @param {any} storeOrState
 * @param {{ method: string, groupMemberBotIds?: string[], excludedGroupIds?: Iterable<string>, allowedGroupIds?: Iterable<string>, group?: Record<string, unknown>, payload?: unknown }} input
 * @returns {{ allowed: boolean, code?: string, reason?: string, excludedBotIds?: string[], payload: unknown, strippedCount: number }}
 */
function filterMixedGroupOrAggregate(storeOrState, input) {
  return evaluateBotExclusionFilter(resolveMatcherIndex(storeOrState), input, {
    excludedCode: EXCLUDED_LOCAL_ONLY_CODE,
    isPathExcludedFn: isPathExcluded,
  });
}

/**
 * Wrap a `workspace-authority` instance with Exclusion-Filtered enforcement
 * rejecting excluded workspaces and symlinks escaping into excluded paths with `EXCLUDED_LOCAL_ONLY`.
 * @param {{
 *   authorizedRoot: () => string | null,
 *   authorizedRoots: () => string[],
 *   resolveAuthorizedCwd: (candidate: unknown) => string | null,
 *   resolveInside: (cwd: unknown, relativePath: unknown) => string | null,
 * }} authority
 * @param {any} exclusionsStore
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
function wrapWorkspaceAuthorityWithExclusions(authority, exclusionsStore, options = {}) {
  if (!authority || typeof authority.resolveAuthorizedCwd !== 'function' || typeof authority.resolveInside !== 'function') {
    throw createCloudError('VALIDATION_ERROR', 'wrapWorkspaceAuthorityWithExclusions requires a valid workspace authority');
  }
  const checkOpts = options.platform ? { platform: options.platform } : undefined;

  function assertNotCorrupt() {
    if (resolveMatcherIndex(exclusionsStore, checkOpts).state.corrupt) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, 'Cloud share exclusions store is corrupt; failing closed');
    }
  }

  function authorizedRoots() {
    const idx = resolveMatcherIndex(exclusionsStore, checkOpts);
    return idx.state.corrupt ? [] : authority.authorizedRoots().filter((root) => !isPathExcluded(idx.state, root, checkOpts));
  }

  function authorizedRoot() {
    const idx = resolveMatcherIndex(exclusionsStore, checkOpts);
    if (idx.state.corrupt) return null;
    const root = authority.authorizedRoot();
    return root && !isPathExcluded(idx.state, root, checkOpts) ? root : null;
  }

  /** @param {unknown} candidate @returns {string | null} */
  function resolveAuthorizedCwd(candidate) {
    assertNotCorrupt();
    if (typeof candidate === 'string' && candidate.trim() && isPathExcluded(exclusionsStore, candidate, checkOpts)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace is excluded (local-only): ${candidate}`);
    }
    const resolved = authority.resolveAuthorizedCwd(candidate);
    if (!resolved) return null;
    if (isPathExcluded(exclusionsStore, resolved, checkOpts)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace is excluded (local-only): ${resolved}`);
    }
    return resolved;
  }

  /** @param {unknown} cwd @param {unknown} relativePath @returns {string | null} */
  function resolveInside(cwd, relativePath) {
    assertNotCorrupt();
    const base = resolveAuthorizedCwd(cwd);
    if (!base) return null;
    const rel = typeof relativePath === 'string' ? relativePath : '';
    const candidateLexical = path.resolve(base, rel);
    const target = authority.resolveInside(base, relativePath);
    if (!target) {
      if (isPathExcluded(exclusionsStore, candidateLexical, checkOpts)) {
        throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Target resolves into excluded local-only path: ${rel}`);
      }
      return null;
    }
    if (isPathExcluded(exclusionsStore, target, checkOpts) || isPathExcluded(exclusionsStore, candidateLexical, checkOpts)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Target is excluded (local-only): ${rel}`);
    }
    return target;
  }

  return { authorizedRoot, authorizedRoots, resolveAuthorizedCwd, resolveInside };
}

/**
 * Create a persistent, stat-cached `cloud-share-exclusions.json` store (`0600` atomic writes).
 * @param {{ userDataDir: string, now?: () => number, platform?: NodeJS.Platform }} options
 */
function createCloudShareExclusionsStore(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'createCloudShareExclusionsStore requires userDataDir');
  }
  const filePath = path.join(path.resolve(options.userDataDir.trim()), EXCLUSIONS_FILENAME);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const platform = options.platform || process.platform;
  /** @type {{ fpKey: string, matcher: ExclusionsMatcherIndex } | null} */
  let cache = null;

  /** @returns {ExclusionsMatcherIndex} */
  function getMatcherIndex() {
    const fp = statFileFingerprintSync(filePath);
    if (cache && fp.key !== null && cache.fpKey === fp.key) return cache.matcher;
    cache = null;
    const read = readFileNoFollowSync(filePath);
    if (read.status === 'missing') {
      const matcher = buildMatcherIndex(emptyExclusionsState(), platform);
      cache = { fpKey: 'missing', matcher };
      return matcher;
    }
    if (read.status !== 'ok') {
      const err = read.error || createCloudError('EXCLUSIONS_UNREADABLE', `Unable to read ${EXCLUSIONS_FILENAME}`);
      return buildMatcherIndex(corruptExclusionsState(err), platform);
    }
    const parsedState = parseExclusionsJson(read.text);
    const matcher = buildMatcherIndex(parsedState, platform);
    if (!parsedState.corrupt && fp.status === 'file') cache = { fpKey: fp.key, matcher };
    return matcher;
  }

  const load = () => cloneExclusionsState(getMatcherIndex().state);
  const isCorrupt = () => getMatcherIndex().state.corrupt;

  /** @param {CloudShareExclusionsState} nextState @returns {CloudShareExclusionsState} */
  function persist(nextState) {
    const doc = {
      version: 1,
      excludedWorkspaceIds: nextState.excludedWorkspaceIds,
      excludedWorkspaceRealpaths: nextState.excludedWorkspaceRealpaths,
      excludedBotIds: nextState.excludedBotIds,
      excludedSessionIds: nextState.excludedSessionIds,
      updatedAtMs: now(),
    };
    assertRegularWriteTarget(filePath);
    cache = null;
    atomicWriteFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    return load();
  }

  /** @returns {CloudShareExclusionsState} */
  function requireWritableState() {
    const current = getMatcherIndex().state;
    if (current.corrupt) {
      throw createCloudError('EXCLUSIONS_CORRUPT', 'Cannot modify corrupt cloud-share-exclusions.json; reset() required', { cause: current.error });
    }
    return cloneExclusionsState(current);
  }

  /** @param {{ workspaceId?: string, path?: string, excluded: boolean }} input */
  function setWorkspaceExcluded(input) {
    const state = requireWritableState();
    const wid = optionalCleanString(input?.workspaceId);
    const wsPathKey = normalizeExclusionRealpath(input?.path, { platform, resolveRealpath: true });
    if (!wid && !wsPathKey) throw createCloudError('VALIDATION_ERROR', 'setWorkspaceExcluded requires workspaceId or path');
    if (input.excluded) {
      if (wid && !state.excludedWorkspaceIds.includes(wid)) state.excludedWorkspaceIds.push(wid);
      if (wsPathKey && !state.excludedWorkspaceRealpaths.some((p) => normalizeExclusionRealpath(p, { platform, resolveRealpath: true }) === wsPathKey)) {
        state.excludedWorkspaceRealpaths.push(wsPathKey);
      }
    } else {
      if (wid) state.excludedWorkspaceIds = state.excludedWorkspaceIds.filter((id) => id !== wid);
      if (wsPathKey) {
        state.excludedWorkspaceRealpaths = state.excludedWorkspaceRealpaths.filter(
          (p) => normalizeExclusionRealpath(p, { platform, resolveRealpath: true }) !== wsPathKey
            && normalizeExclusionRealpath(p, { platform, resolveRealpath: false }) !== wsPathKey,
        );
      }
    }
    return persist(state);
  }

  /** @param {'excludedBotIds' | 'excludedSessionIds'} field @param {string} rawId @param {boolean} excluded @param {string} label */
  function toggleIdExclusion(field, rawId, excluded, label) {
    const state = requireWritableState();
    const cleanId = optionalCleanString(rawId);
    if (!cleanId) throw createCloudError('VALIDATION_ERROR', `${label} requires a non-empty id`);
    state[field] = excluded
      ? (state[field].includes(cleanId) ? state[field] : [...state[field], cleanId])
      : state[field].filter((id) => id !== cleanId);
    return persist(state);
  }

  const store = {
    filePath,
    _getMatcherIndex: getMatcherIndex,
    load,
    isCorrupt,
    setWorkspaceExcluded,
    /** @param {string} botId @param {boolean} excluded */
    setBotExcluded: (botId, excluded) => toggleIdExclusion('excludedBotIds', botId, excluded, 'setBotExcluded'),
    /** @param {string} sessionId @param {boolean} excluded */
    setSessionExcluded: (sessionId, excluded) => toggleIdExclusion('excludedSessionIds', sessionId, excluded, 'setSessionExcluded'),
    reset: () => persist(emptyExclusionsState()),
    /** @param {unknown} targetPath */
    isPathExcluded: (targetPath) => isPathExcluded(store, targetPath, { platform }),
    /** @param {{ workspaceId?: string, id?: string, path?: string, cwd?: string, workspacePath?: string } | null | undefined} workspace */
    isWorkspaceExcluded: (workspace) => isWorkspaceExcluded(store, workspace, { platform }),
    /** @param {Parameters<typeof isSessionExcluded>[1]} sessionCtx */
    isSessionExcluded: (sessionCtx) => isSessionExcluded(store, sessionCtx, { platform }),
    /** @param {unknown} botId */
    isBotExcluded: (botId) => isBotExcluded(store, botId),
    /** @param {Parameters<typeof filterMixedGroupOrAggregate>[1]} input */
    filterMixedGroupOrAggregate: (input) => filterMixedGroupOrAggregate(store, input),
  };
  return store;
}

module.exports = {
  EXCLUSIONS_FILENAME,
  EXCLUDED_LOCAL_ONLY_CODE,
  normalizeExclusionRealpath,
  createCloudShareExclusionsStore,
  isPathExcluded,
  isWorkspaceExcluded,
  isSessionExcluded,
  isBotExcluded,
  filterMixedGroupOrAggregate,
  wrapWorkspaceAuthorityWithExclusions,
};
