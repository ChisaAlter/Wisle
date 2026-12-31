'use strict';

/**
 * Source-side Live Federation inbound RPC handlers (`cloud-share-dispatch.js`):
 * - Client-side triple gate (`cloudShareEnabled && tunnelSpaceId === accountHubSpaceId && actorUserId === activeSession.userId`)
 * - Secret file barrier (`.env*` case-insensitive + `.kube`/`.ssh`/`.aws`/`.gnupg`)
 * - Cursor-paginated `fs.list`, ranged `fs.read`, and bounded `fs.readImage`
 * - `host.workspaceFiles.{list,stat,read,readImage,changes}` with fail-closed `workspaceFileScopeId` resolution
 * - `host.session.{page,projections,catalog,create,prompt,cancel}` with recursive `parentSessionId` exclusion checks,
 *   Remote Permission Preset Cap, and `clientRequestId` idempotency + `turn_ack`
 * - `host.dshBots.{read,mutate}` with split allowlists, blocked admin methods, and fail-closed `filterMixedGroupOrAggregate`
 */

const fs = require('node:fs');
const path = require('node:path');
const { forwardHostRpc } = require('../../../shared/dshd-host-tunnel');
const { IMAGE_MAX_BYTES, forwardWorkspaceImage } = require('../../../shared/dshd-workspace-image');
const { createCloudError, isPlainObject } = require('../../crypto-envelope');
const { EXCLUDED_LOCAL_ONLY_CODE } = require('./cloud-share-exclusions');
const { createDshBotsRpcHandler } = require('./cloud-share-bot-filter');
const { parsePeerWorkspaceFileScopeId } = require('./cloud-share-id');
const { hasSensitivePathSegment, isSensitivePathSegment, isSensitiveSecretPath } = require('./secret-file-barrier');

const MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_FS_LIST_LIMIT = 500;
const MAX_FS_LIST_LIMIT = 2000;
const PROMPT_ACK_TTL_MS = 120_000;
const MAX_PROMPT_ACK_ENTRIES = 512;

const REMOTE_PERMISSION_PRESET_CAP = 'workspace-write';
const REMOTE_SAFE_PERMISSION_PRESETS = Object.freeze(new Set([
  'default', 'read-only', 'ask', 'plan', 'workspace-write', 'supervised', 'safe',
]));
const REMOTE_DISALLOWED_PERMISSION_PRESETS = Object.freeze(new Set([
  'auto', 'full-auto', 'bypass', 'bypass-permissions', 'dangerously-skip-permissions',
  'unrestricted', 'yolo', 'allow-all', 'auto-approve', 'auto-approve-all',
]));

const CLOUD_SHARE_RPC_METHODS = Object.freeze(new Set([
  'host.workspaceFiles.list', 'host.workspaceFiles.stat', 'host.workspaceFiles.read',
  'host.workspaceFiles.readImage', 'host.workspaceFiles.changes',
  'host.session.page', 'host.session.projections', 'host.session.catalog',
  'host.session.create', 'host.session.ensureBlank', 'host.session.prompt', 'host.session.cancel',
  'host.session.rename', 'host.session.selectModel',
  'host.workspace.pinSession', 'host.workspace.unpinSession',
  'host.workspace.archiveSession', 'host.workspace.unarchiveSession',
  'host.sessionStatus.mark',
  'host.events.result', 'host.dshBots.read', 'host.dshBots.mutate',
]));

/** @param {unknown} v @returns {string} */
function cleanStr(v) { return typeof v === 'string' ? v.trim() : ''; }

/** @param {unknown[]} values @returns {string} */
function firstCleanStr(values) {
  for (const v of values) {
    const s = cleanStr(v);
    if (s) return s;
  }
  return '';
}

/** @param {Record<string, any>} params @returns {Record<string, any>} */
function unwrapSessionRequestParams(params) {
  const args = isPlainObject(params?.args) ? params.args : params;
  return isPlainObject(args?.request) ? args.request : (isPlainObject(args) ? args : {});
}

/** @param {Record<string, any>} params @param {Record<string, any>} inner */
function extractSessionAddressInfo(params, inner) {
  const rawAddr = isPlainObject(inner.address) ? inner.address : (isPlainObject(params.address) ? params.address : null);
  const sessionId = firstCleanStr([inner.sessionId, rawAddr?.childSessionId, rawAddr?.sessionId, params.sessionId, params.args?.sessionId]);
  const parentSessionId = firstCleanStr([rawAddr?.parentSessionId, inner.parentSessionId]);
  return { rawAddr, sessionId, parentSessionId };
}

/** @param {Record<string, any>} params */
function normalizeSessionPageRequest(params) {
  const inner = unwrapSessionRequestParams(params);
  const { rawAddr, sessionId, parentSessionId } = extractSessionAddressInfo(params, inner);
  const addrSid = cleanStr(rawAddr?.sessionId);
  const address = rawAddr
    ? (rawAddr.kind === undefined && addrSid ? { ...rawAddr, kind: 'session', sessionId: addrSid } : rawAddr)
    : { kind: 'session', sessionId };
  const { sessionId: _sid, address: _addr, ...rest } = inner;
  return { sessionId, parentSessionId, request: { ...rest, address } };
}

/** @param {Record<string, any>} next @param {Record<string, any>} params */
function ensurePromptContentArray(next, params) {
  if (!Array.isArray(next.content) || next.content.length === 0) {
    const rawText = typeof next.text === 'string' ? next.text : (typeof params.text === 'string' ? params.text : '');
    next.content = rawText ? [{ type: 'text', text: rawText }] : (Array.isArray(next.content) ? next.content : []);
  }
  delete next.text;
}

/** @param {any} store @returns {boolean} */
function hasAnyExclusions(store) {
  if (!store) return false;
  const state = store.load();
  return state.excludedWorkspaceIds.length > 0 || state.excludedWorkspaceRealpaths.length > 0
    || state.excludedBotIds.length > 0 || state.excludedSessionIds.length > 0;
}

/** @param {unknown} method @returns {boolean} */
function isCloudShareRpcMethod(method) {
  return typeof method === 'string' && CLOUD_SHARE_RPC_METHODS.has(method.trim());
}

/** @param {Buffer} data @returns {string} */
function detectImageMediaType(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (data.length >= 14 && data.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
  throw createCloudError('UNSUPPORTED_MEDIA_TYPE', 'File is not a supported PNG, JPEG, GIF, WebP, or BMP image');
}

/** @param {string | null | undefined} candidatePath @param {string} [label] */
function assertNotSensitiveSecretPath(candidatePath, label = 'Path') {
  if (!candidatePath) return;
  if (hasSensitivePathSegment(candidatePath) || isSensitiveSecretPath(candidatePath)) {
    throw createCloudError('SENSITIVE_PATH_BLOCKED', `${label} is blocked by secret-file barrier`);
  }
}

/** @param {unknown} rawCursor @returns {number} */
function decodeListCursor(rawCursor) {
  if (rawCursor === undefined || rawCursor === null || rawCursor === '') return 0;
  if (typeof rawCursor === 'number' && Number.isSafeInteger(rawCursor) && rawCursor >= 0) return rawCursor;
  if (typeof rawCursor !== 'string') throw createCloudError('VALIDATION_ERROR', 'fs.list cursor must be a valid cursor token');
  const trimmed = rawCursor.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'));
    if (isPlainObject(parsed) && typeof parsed.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0) {
      return parsed.offset;
    }
  } catch { /* fall through */ }
  throw createCloudError('VALIDATION_ERROR', 'fs.list cursor is invalid');
}

/** @param {number} offset @returns {string} */
function encodeListCursor(offset) { return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url'); }

/** @param {{ authority: any, cwd: string | undefined, relativePath: string | undefined, params: Record<string, any>, exclusionsStore?: any, resolveAuthorizedTarget: Function }} args */
async function listDirectoryPaginated({ authority, cwd: rawRoot, relativePath, params, exclusionsStore, resolveAuthorizedTarget }) {
  if (!rawRoot) {
    const roots = authority.authorizedRoots()
      .filter((/** @type {string} */ r) => !isSensitiveSecretPath(r) && (!exclusionsStore || !exclusionsStore.isPathExcluded(r)));
    return { cwd: null, entries: roots.map((/** @type {string} */ root) => ({ name: root, path: root, kind: 'directory' })), hasMore: false, nextCursor: null };
  }
  assertNotSensitiveSecretPath(rawRoot, 'Workspace');
  assertNotSensitiveSecretPath(relativePath, 'Target');
  const { cwd, targetPath } = resolveAuthorizedTarget(authority, rawRoot, relativePath);
  const dir = targetPath || cwd;
  assertNotSensitiveSecretPath(dir, 'Directory');
  const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  const filtered = dirents
    .filter((d) => !(d.name === '.git' || d.isSymbolicLink() || isSensitivePathSegment(d.name) || (exclusionsStore && exclusionsStore.isPathExcluded(path.join(dir, d.name)))))
    .sort((a, b) => a.name.localeCompare(b.name));
  const offset = decodeListCursor(params?.cursor);
  const rawLimit = params?.limit;
  const limit = Number.isFinite(rawLimit) && Number(rawLimit) > 0 ? Math.min(MAX_FS_LIST_LIMIT, Math.trunc(Number(rawLimit))) : DEFAULT_FS_LIST_LIMIT;
  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < filtered.length;
  const entries = await Promise.all(page.map(async d => {
    const type = d.isDirectory() ? 'directory' : d.isFile() ? 'file' : 'other';
    const stat = d.isFile() ? await fs.promises.lstat(path.join(dir, d.name)).catch(() => null) : null;
    return { name: d.name, type, kind: type, ...(stat?.isFile() ? { size: stat.size } : {}) };
  }));
  return {
    cwd: dir, entries, truncated: hasMore,
    hasMore, nextCursor: hasMore ? encodeListCursor(nextOffset) : null, totalCount: filtered.length,
  };
}

// Android and mobile web use one-based line ranges. Preserve the separate
// zero-based byte range contract used by file transfer clients.
/** @param {Buffer} buf @param {Record<string, any>} range */
function textPage(buf, range) {
  const { offset = 1, limit = 200 } = range;
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw createCloudError('VALIDATION_ERROR', 'Invalid text line range');
  }
  const lines = buf.toString('utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const page = lines.slice(offset - 1, offset - 1 + Math.min(limit, 2000));
  const text = page.join('\n');
  return { text, offset, lines: page.length, bytes: Buffer.byteLength(text), eof: offset - 1 + page.length >= lines.length };
}

/** @param {{ targetPath: string, params: Record<string, any> }} args */
async function readAuthorizedFileRange({ targetPath, params }) {
  assertNotSensitiveSecretPath(targetPath, 'File');
  const stat = await fs.promises.stat(targetPath);
  if (!stat.isFile()) throw createCloudError('VALIDATION_ERROR', 'Target is not a regular file');
  const encoding = params?.encoding === 'base64' ? 'base64' : 'utf8';
  const hasRange = params?.offset !== undefined || params?.length !== undefined;
  if (!hasRange) {
    if (stat.size > MAX_READ_BYTES) throw createCloudError('FILE_TOO_LARGE', 'File exceeds tunnel read limit');
    const buf = await fs.promises.readFile(targetPath);
    if (isPlainObject(params.range)) return textPage(buf, params.range);
    return { content: buf.toString(encoding), encoding, size: buf.length };
  }
  const offset = params.offset === undefined ? 0 : Number(params.offset);
  const requestedLen = params.length === undefined ? MAX_READ_BYTES : Number(params.length);
  if (!Number.isSafeInteger(offset) || offset < 0) throw createCloudError('VALIDATION_ERROR', 'fs.read offset must be a non-negative integer');
  if (!Number.isSafeInteger(requestedLen) || requestedLen <= 0) throw createCloudError('VALIDATION_ERROR', 'fs.read length must be a positive integer');
  const readLength = Math.min(MAX_READ_BYTES, requestedLen, Math.max(0, stat.size - offset));
  if (readLength <= 0) return { content: '', encoding, size: 0, offset, totalSize: stat.size, eof: true };
  const fh = await fs.promises.open(targetPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(readLength);
    const { bytesRead } = await fh.read(buf, 0, readLength, offset);
    return { content: buf.subarray(0, bytesRead).toString(encoding), encoding, size: bytesRead, offset, totalSize: stat.size, eof: offset + bytesRead >= stat.size };
  } finally {
    await fh.close();
  }
}

/** @param {string} targetPath */
async function readAuthorizedImageFile(targetPath) {
  assertNotSensitiveSecretPath(targetPath, 'Image');
  const stat = await fs.promises.stat(targetPath);
  if (!stat.isFile()) throw createCloudError('VALIDATION_ERROR', 'Target is not a regular file');
  if (stat.size <= 0 || stat.size > IMAGE_MAX_BYTES) throw createCloudError('FILE_TOO_LARGE', `Image exceeds ${IMAGE_MAX_BYTES} byte limit`);
  const data = await fs.promises.readFile(targetPath);
  return { absolutePath: targetPath, bytes: data.length, mediaType: detectImageMediaType(data), data: data.toString('base64') };
}

/**
 * Cap any requested permission preset so remote peers cannot escalate to unrestricted auto mode.
 * @param {Record<string, any>} params
 * @returns {{ params: Record<string, any>, capped: boolean, effectivePreset: string | null }}
 */
function applyRemotePermissionPresetCap(params) {
  const next = { ...params };
  let capped = false;
  /** @type {string | null} */
  let effectivePreset = null;
  for (const key of ['permissionPreset', 'permissionMode', 'preset']) {
    const raw = cleanStr(next[key]);
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (REMOTE_DISALLOWED_PERMISSION_PRESETS.has(lower) || !REMOTE_SAFE_PERMISSION_PRESETS.has(lower)) {
      next[key] = REMOTE_PERMISSION_PRESET_CAP;
      capped = true;
      effectivePreset = REMOTE_PERMISSION_PRESET_CAP;
    } else {
      effectivePreset = lower;
    }
  }
  for (const containerKey of ['request', 'args']) {
    if (!isPlainObject(next[containerKey])) continue;
    const nested = applyRemotePermissionPresetCap(next[containerKey]);
    next[containerKey] = nested.params;
    if (nested.capped) capped = true;
    if (nested.effectivePreset) effectivePreset = nested.effectivePreset;
  }
  return { params: next, capped, effectivePreset };
}

/** @param {Record<string, any>} params */
function normalizeSessionPromptRequest(params) {
  const inner = unwrapSessionRequestParams(params);
  const { sessionId, parentSessionId } = extractSessionAddressInfo(params, inner);
  const clientRequestId = firstCleanStr([
    inner.clientRequestId, inner.requestId, params.clientRequestId, params.requestId, params.args?.clientRequestId, params.args?.requestId,
  ]);
  /** @type {Record<string, any>} */
  const merged = { ...inner };
  for (const key of ['permissionPreset', 'permissionMode', 'preset']) {
    if (merged[key] === undefined && params[key] !== undefined) merged[key] = params[key];
  }
  const capped = applyRemotePermissionPresetCap(merged);
  const request = {
    ...capped.params,
    sessionId,
    requestId: cleanStr(capped.params.requestId) || clientRequestId,
    mode: cleanStr(capped.params.mode) || 'queue',
  };
  ensurePromptContentArray(request, params);
  return { sessionId, parentSessionId, clientRequestId, capped, request };
}

/**
 * Build the client-side triple-gate context and enforce it for all cloud-share inbound RPCs.
 * @param {{
 *   getCloudShareContext?: () => {
 *     cloudShareEnabled: boolean,
 *     accountHubSpaceId: string | null,
 *     ownerUserId: string | null,
 *     machineId?: string | null,
 *     exclusionsStore?: any,
 *     resolveWorkspaceById?: (id: string) => Record<string, any> | null,
 *     resolveSessionContext?: (id: string) => Record<string, any> | null,
 *     resolveParentSession?: (id: string) => Record<string, any> | null,
 *     resolveApprovalSessionId?: (eventId: string) => string | null,
 *     forwardRemoteApprovalDecision?: (params: { eventId: string, clientId?: string, outcome: Record<string, any>, action?: string, actorUserId?: string, peerMachineId?: string }) => Promise<any>,
 *     getHarnessOrigin?: () => string | null,
 *     getHarnessCookie?: () => string | null,
 *     fetchImpl?: typeof fetch,
 *   } | null,
 *   getAuthority: () => any,
 *   resolveAuthorizedTarget: Function,
 *   now?: () => number,
 * }} deps
 */
function createCloudShareDispatchHandlers(deps) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  /** @type {Map<string, { ack: Record<string, any>, expiresAtMs: number }>} */
  const promptAckCache = new Map();
  /** Freshly created live-share sessions may lag local catalog cache; keep bounded context for immediate exclusion checks. */
  const createdSessionContexts = new Map();

  /** @param {any} ctx @param {unknown} value @param {Record<string, any>} params */
  function rememberCreatedSession(ctx, value, params) {
    const sid = isPlainObject(value) ? cleanStr(value.sessionId) : '';
    if (!sid) return;
    if (createdSessionContexts.size >= 512 && !createdSessionContexts.has(sid)) {
      const oldest = createdSessionContexts.keys().next().value;
      if (oldest !== undefined) createdSessionContexts.delete(oldest);
    }
    const inner = unwrapSessionRequestParams(params);
    const workspaceId = firstCleanStr([inner.workspaceId, params.workspaceId]);
    const explicitCwd = firstCleanStr([inner.cwd, inner.workspacePath, params.cwd, params.workspacePath]);
    const resolvedWsPath = !explicitCwd && workspaceId ? cleanStr(ctx?.resolveWorkspaceById?.(workspaceId)?.path) : '';
    const cwd = explicitCwd || resolvedWsPath || (isPlainObject(value) ? firstCleanStr([value.cwd, value.workspacePath]) : '');
    createdSessionContexts.set(sid, { sessionId: sid, cwd, workspacePath: cwd, workspaceId });
  }

  function getCtx() {
    return typeof deps.getCloudShareContext === 'function' ? deps.getCloudShareContext() : null;
  }

  /**
   * Build `ownerLiveShareContext` for `deviceTrust.evaluateInboundAction`.
   * @param {Record<string, any>} request
   */
  function buildOwnerLiveShareContext(request) {
    const ctx = getCtx();
    const reqSpaceId = cleanStr(request?.spaceId);
    const actorUserId = cleanStr(request?.actorUserId);
    const hubSpaceId = cleanStr(ctx?.accountHubSpaceId);
    const ownerUserId = cleanStr(ctx?.ownerUserId);
    const machineId = cleanStr(ctx?.machineId);
    const corrupt = Boolean(ctx?.exclusionsStore?.isCorrupt?.());
    /** @type {Record<string, any>} */
    const out = {
      cloudShareEnabled: Boolean(ctx?.cloudShareEnabled && !corrupt),
      isAccountHubSpace: Boolean(hubSpaceId && reqSpaceId && reqSpaceId === hubSpaceId),
      isSameOwnerActor: Boolean(ownerUserId && actorUserId && actorUserId === ownerUserId),
    };
    if (reqSpaceId) out.spaceId = reqSpaceId;
    if (hubSpaceId) out.accountHubSpaceId = hubSpaceId;
    if (actorUserId) out.actorUserId = actorUserId;
    if (ownerUserId) out.ownerUserId = ownerUserId;
    if (machineId) out.machineId = machineId;
    return out;
  }

  /**
   * Enforce the client-side triple gate fail-closed before executing any cloud-share RPC.
   * @param {Record<string, any>} request
   */
  function assertTripleGate(request) {
    const ctx = getCtx();
    if (!ctx) throw createCloudError('CLOUD_SHARE_DISABLED', 'Cloud sharing is not enabled on this device');
    if (ctx.exclusionsStore?.isCorrupt?.()) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, 'Cloud share exclusions store is corrupt; failing closed');
    }
    const liveCtx = buildOwnerLiveShareContext(request);
    if (!liveCtx.cloudShareEnabled) {
      throw createCloudError('CLOUD_SHARE_DISABLED', 'Cloud sharing is disabled on this device');
    }
    if (!liveCtx.isAccountHubSpace) {
      throw createCloudError('CLOUD_SHARE_SPACE_MISMATCH', 'Inbound cloud-share RPC must arrive on verified Account Hub space');
    }
    if (!liveCtx.isSameOwnerActor) {
      throw createCloudError('CLOUD_SHARE_ACTOR_MISMATCH', 'Inbound cloud-share RPC actorUserId does not match local account owner');
    }
    return ctx;
  }

  /** @param {any} ctx @param {string} sessionId */
  function assertSessionAllowed(ctx, sessionId) {
    const cleanId = cleanStr(sessionId);
    if (!cleanId) throw createCloudError('VALIDATION_ERROR', 'sessionId is required');
    const store = ctx.exclusionsStore;
    if (!store) return null;
    if (store.isCorrupt()) throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, 'Exclusions store corrupt');
    const cached = createdSessionContexts.get(cleanId);
    const sess = ctx.resolveSessionContext?.(cleanId) || (cached?.cwd ? cached : null);
    if (!sess) {
      if (hasAnyExclusions(store) || store.isSessionExcluded({ sessionId: cleanId })) {
        throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Session cannot be verified against exclusions: ${cleanId}`);
      }
      return null;
    }
    const excluded = store.isSessionExcluded({
      ...sess,
      sessionId: cleanId,
      resolveParentSession: ctx.resolveParentSession,
    });
    if (excluded) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Session is excluded (local-only): ${cleanId}`);
    }
    return sess;
  }

  /** @param {any} ctx @param {string} localWsId @returns {string} */
  function resolveWorkspacePathByLocalId(ctx, localWsId) {
    const store = ctx.exclusionsStore;
    if (store?.isWorkspaceExcluded?.({ workspaceId: localWsId })) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace is excluded (local-only): ${localWsId}`);
    }
    const ws = ctx.resolveWorkspaceById?.(localWsId) || null;
    if (!ws || !cleanStr(ws.path)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace scope cannot be resolved fail-closed: ${localWsId}`);
    }
    if (store?.isWorkspaceExcluded?.(ws)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace is excluded (local-only): ${localWsId}`);
    }
    return cleanStr(ws.path);
  }

  /** @param {any} ctx @param {string} sessionId @returns {string} */
  function resolveSessionWorkspacePath(ctx, sessionId) {
    const sess = assertSessionAllowed(ctx, sessionId);
    return cleanStr(sess?.cwd || sess?.workspacePath || ctx.resolveWorkspaceById?.(cleanStr(sess?.workspaceId))?.path);
  }

  /** @param {any} ctx @param {Record<string, any>} params */
  function resolveWorkspaceFileScopeDir(ctx, params) {
    if (ctx.exclusionsStore?.isCorrupt?.()) throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, 'Exclusions store corrupt');
    const scopeId = cleanStr(params.workspaceFileScopeId || params.args?.workspaceFileScopeId);
    const sessionId = cleanStr(params.sessionId || params.args?.sessionId);
    let wsPath = '';
    if (scopeId) {
      const parsedPeer = parsePeerWorkspaceFileScopeId(scopeId);
      const localWsId = parsedPeer ? parsedPeer.localWorkspaceId : (scopeId.startsWith('ws~') ? scopeId.slice(3) : '');
      wsPath = localWsId ? resolveWorkspacePathByLocalId(ctx, localWsId) : resolveSessionWorkspacePath(ctx, scopeId);
    } else if (sessionId) {
      wsPath = resolveSessionWorkspacePath(ctx, sessionId);
    }
    if (!wsPath) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, 'workspaceFileScopeId or sessionId could not be resolved fail-closed');
    }
    assertNotSensitiveSecretPath(wsPath, 'Workspace');
    const authorizedCwd = deps.getAuthority().resolveAuthorizedCwd(wsPath);
    if (!authorizedCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'Workspace scope is outside workspace-authority');
    return { cwd: authorizedCwd, scopeId };
  }

  /** @param {any} ctx */
  function requireHarnessConnection(ctx) {
    const origin = cleanStr(ctx.getHarnessOrigin?.());
    if (!origin) throw createCloudError('HARNESS_UNAVAILABLE', 'Local Harness origin is unavailable');
    return { origin, cookie: ctx.getHarnessCookie?.() || '', fetchImpl: ctx.fetchImpl || fetch };
  }

  /** @param {string} key @param {Record<string, any>} ack */
  function storePromptAck(key, ack) {
    const ts = now();
    for (const [k, v] of promptAckCache.entries()) {
      if (v.expiresAtMs <= ts) promptAckCache.delete(k);
    }
    if (promptAckCache.size >= MAX_PROMPT_ACK_ENTRIES) {
      const oldest = promptAckCache.keys().next().value;
      if (oldest !== undefined) promptAckCache.delete(oldest);
    }
    promptAckCache.set(key, { ack, expiresAtMs: ts + PROMPT_ACK_TTL_MS });
  }

  const handleDshBotsRpc = createDshBotsRpcHandler({
    excludedCode: EXCLUDED_LOCAL_ONLY_CODE,
    getAuthority: deps.getAuthority,
    assertNotSensitiveSecretPath,
    requireHarnessConnection,
  });

  /** @param {any} ctx @param {string} method @param {Record<string, any>} payload @param {string} fallbackCode @param {string} fallbackMsg */
  async function callHarnessSessionRpc(ctx, method, payload, fallbackCode, fallbackMsg) {
    const harness = requireHarnessConnection(ctx);
    const res = /** @type {any} */ (await forwardHostRpc({ ...harness, method, payload, wireMode: 'harness' }));
    if (!res?.ok) throw createCloudError(cleanStr(res?.error?.code) || fallbackCode, cleanStr(res?.error?.message) || fallbackMsg);
    return res.value;
  }

  /** @param {any} ctx @param {Record<string, any>} params */
  function assertSessionCreateTargetAllowed(ctx, params) {
    const inner = unwrapSessionRequestParams(params);
    const cwd = firstCleanStr([inner.cwd, inner.workspacePath, params.cwd, params.workspacePath]);
    const workspaceId = firstCleanStr([inner.workspaceId, params.workspaceId]);
    const resolvedWsPath = !cwd && workspaceId ? cleanStr(ctx.resolveWorkspaceById?.(workspaceId)?.path) : '';
    const effectiveCwd = cwd || resolvedWsPath;
    if (workspaceId && ctx.exclusionsStore?.isWorkspaceExcluded?.({ workspaceId, path: effectiveCwd || undefined })) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace is excluded (local-only): ${workspaceId}`);
    }
    if (!effectiveCwd) return;
    assertNotSensitiveSecretPath(effectiveCwd, 'Workspace');
    if (ctx.exclusionsStore?.isPathExcluded?.(effectiveCwd)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Workspace is excluded (local-only): ${effectiveCwd}`);
    }
    if (!deps.getAuthority().resolveAuthorizedCwd(effectiveCwd)) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', 'Target cwd is outside workspace-authority');
    }
  }

  /** @param {any} ctx @param {string} eventId @param {string} suppliedSid */
  function assertApprovalSessionAllowed(ctx, eventId, suppliedSid) {
    const pendingSid = cleanStr(ctx.resolveApprovalSessionId?.(eventId));
    if (suppliedSid && pendingSid && suppliedSid !== pendingSid) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, 'Approval eventId does not match supplied sessionId');
    }
    const targetSid = pendingSid || suppliedSid;
    if (targetSid) assertSessionAllowed(ctx, targetSid);
    else if (hasAnyExclusions(ctx.exclusionsStore)) {
      throw createCloudError(EXCLUDED_LOCAL_ONLY_CODE, `Approval session cannot be verified against exclusions: ${eventId}`);
    }
  }

  /** @type {Record<string, (params: Record<string, any>, request: Record<string, any>) => Promise<any>>} */
  const handlers = {
    'host.workspaceFiles.changes': async (payload, request) => {
      const params = isPlainObject(payload.args) ? payload.args : payload;
      const ctx = assertTripleGate(request);
      resolveWorkspaceFileScopeDir(ctx, params);
      return { kind: 'ready', watchSupported: false, code: 'workspace-file/watch-unsupported' };
    },

    'host.workspaceFiles.list': async (payload, request) => {
      const params = isPlainObject(payload.args) ? payload.args : payload;
      const ctx = assertTripleGate(request);
      const { cwd } = resolveWorkspaceFileScopeDir(ctx, params);
      const rel = cleanStr(params.path || params.relativePath || params.subPath) || undefined;
      return await listDirectoryPaginated({
        authority: deps.getAuthority(), cwd, relativePath: rel, params,
        exclusionsStore: ctx.exclusionsStore, resolveAuthorizedTarget: deps.resolveAuthorizedTarget,
      });
    },

    'host.workspaceFiles.stat': async (payload, request) => {
      const params = isPlainObject(payload.args) ? payload.args : payload;
      const ctx = assertTripleGate(request);
      const { cwd } = resolveWorkspaceFileScopeDir(ctx, params);
      const rel = cleanStr(params.path || params.relativePath || params.targetPath) || undefined;
      assertNotSensitiveSecretPath(rel, 'File');
      const { targetPath } = deps.resolveAuthorizedTarget(deps.getAuthority(), cwd, rel);
      const target = targetPath || cwd;
      assertNotSensitiveSecretPath(target, 'File');
      const stat = await fs.promises.stat(target);
      return { path: target, size: stat.size, isFile: stat.isFile(), isDirectory: stat.isDirectory(), mtimeMs: stat.mtimeMs };
    },

    'host.workspaceFiles.read': async (payload, request) => {
      const params = isPlainObject(payload.args) ? payload.args : payload;
      const ctx = assertTripleGate(request);
      const { cwd } = resolveWorkspaceFileScopeDir(ctx, params);
      const rel = cleanStr(params.path || params.relativePath || params.targetPath);
      if (!rel) throw createCloudError('VALIDATION_ERROR', 'host.workspaceFiles.read requires path');
      assertNotSensitiveSecretPath(rel, 'File');
      const { targetPath } = deps.resolveAuthorizedTarget(deps.getAuthority(), cwd, rel);
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'host.workspaceFiles.read requires targetPath');
      return await readAuthorizedFileRange({ targetPath, params });
    },

    'host.workspaceFiles.readImage': async (payload, request) => {
      const params = isPlainObject(payload.args) ? payload.args : payload;
      const ctx = assertTripleGate(request);
      const { cwd, scopeId } = resolveWorkspaceFileScopeDir(ctx, params);
      const rel = cleanStr(params.path || params.relativePath || params.targetPath);
      if (!rel) throw createCloudError('VALIDATION_ERROR', 'host.workspaceFiles.readImage requires path');
      assertNotSensitiveSecretPath(rel, 'Image');
      const { targetPath } = deps.resolveAuthorizedTarget(deps.getAuthority(), cwd, rel);
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'host.workspaceFiles.readImage requires targetPath');
      if (scopeId && !scopeId.startsWith('ws~') && !parsePeerWorkspaceFileScopeId(scopeId) && cleanStr(ctx.getHarnessOrigin?.())) {
        const harness = requireHarnessConnection(ctx);
        const forwarded = await forwardWorkspaceImage({ ...harness, payload: { workspaceFileScopeId: scopeId, path: rel } });
        if (forwarded.ok) return forwarded.value;
      }
      return await readAuthorizedImageFile(targetPath);
    },

    'host.session.page': async (params, request) => {
      const ctx = assertTripleGate(request);
      const { sessionId, parentSessionId, request: normalizedReq } = normalizeSessionPageRequest(params);
      assertSessionAllowed(ctx, sessionId);
      if (parentSessionId) assertSessionAllowed(ctx, parentSessionId);
      return await callHarnessSessionRpc(ctx, 'session.history', { args: { request: normalizedReq } }, 'SESSION_PAGE_FAILED', 'session/page failed');
    },

    'host.session.projections': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'session.projections', params, 'SESSION_PROJECTIONS_FAILED', 'session/projections failed');
    },

    'host.session.catalog': async (params, request) => {
      const ctx = assertTripleGate(request);
      if (cleanStr(params.sessionId)) assertSessionAllowed(ctx, cleanStr(params.sessionId));
      const harness = requireHarnessConnection(ctx);
      const [modelsRes, presetsRes] = await Promise.allSettled([
        forwardHostRpc({ ...harness, method: 'session.models', payload: params, wireMode: 'harness' }),
        forwardHostRpc({ ...harness, method: 'permissionPresets.catalog', payload: {}, wireMode: 'harness' }),
      ]);
      const mVal = modelsRes.status === 'fulfilled' ? /** @type {any} */ (modelsRes.value) : null;
      const pVal = presetsRes.status === 'fulfilled' ? /** @type {any} */ (presetsRes.value) : null;
      const models = mVal?.ok ? mVal.value : null;
      const rawPresets = pVal?.ok ? pVal.value : null;
      const filteredPresets = isPlainObject(rawPresets) && Array.isArray(rawPresets.presets)
        ? {
          ...rawPresets,
          presets: rawPresets.presets.filter((/** @type {any} */ p) => {
            const id = cleanStr(p?.id || p?.value || p?.name).toLowerCase();
            return !id || REMOTE_SAFE_PERMISSION_PRESETS.has(id);
          }),
        }
        : rawPresets;
      return { models, permissionPresets: filteredPresets, remotePermissionPresetCap: REMOTE_PERMISSION_PRESET_CAP };
    },

    'host.session.create': async (params, request) => {
      const ctx = assertTripleGate(request);
      assertSessionCreateTargetAllowed(ctx, params);
      const capped = applyRemotePermissionPresetCap(params);
      const value = await callHarnessSessionRpc(ctx, 'session.create', capped.params, 'SESSION_CREATE_FAILED', 'session/create failed');
      rememberCreatedSession(ctx, value, capped.params);
      return isPlainObject(value)
        ? { ...value, remotePermissionPresetCap: REMOTE_PERMISSION_PRESET_CAP, ...(capped.capped ? { permissionPresetCapped: true } : {}) }
        : value;
    },

    'host.session.ensureBlank': async (params, request) => {
      const ctx = assertTripleGate(request);
      assertSessionCreateTargetAllowed(ctx, params);
      const inner = unwrapSessionRequestParams(params);
      const preferredSid = firstCleanStr([inner.preferredSessionId, params.preferredSessionId]);
      if (preferredSid) assertSessionAllowed(ctx, preferredSid);
      const capped = applyRemotePermissionPresetCap(params);
      return await callHarnessSessionRpc(ctx, 'session.ensureBlank', capped.params, 'SESSION_ENSURE_BLANK_FAILED', 'session/ensureBlank failed');
    },

    'host.session.rename': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'session.rename', params, 'SESSION_RENAME_FAILED', 'session/rename failed');
    },

    'host.session.selectModel': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'session.selectModel', params, 'SESSION_SELECT_MODEL_FAILED', 'session/selectModel failed');
    },

    'host.workspace.pinSession': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'workspace.pinSession', params, 'WORKSPACE_PIN_FAILED', 'workspace/pinSession failed');
    },

    'host.workspace.unpinSession': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'workspace.unpinSession', params, 'WORKSPACE_UNPIN_FAILED', 'workspace/unpinSession failed');
    },

    'host.workspace.archiveSession': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'workspace.archiveSession', params, 'WORKSPACE_ARCHIVE_FAILED', 'workspace/archiveSession failed');
    },

    'host.workspace.unarchiveSession': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'workspace.unarchiveSession', params, 'WORKSPACE_UNARCHIVE_FAILED', 'workspace/unarchiveSession failed');
    },

    'host.sessionStatus.mark': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'sessionStatus.mark', params, 'SESSION_STATUS_MARK_FAILED', 'sessionStatus/mark failed');
    },

    'host.session.prompt': async (params, request) => {
      const ctx = assertTripleGate(request);
      const { sessionId, parentSessionId, clientRequestId, capped, request: normalizedReq } = normalizeSessionPromptRequest(params);
      assertSessionAllowed(ctx, sessionId);
      if (parentSessionId) assertSessionAllowed(ctx, parentSessionId);
      if (!clientRequestId) {
        throw createCloudError('VALIDATION_ERROR', 'host.session.prompt requires clientRequestId for idempotency');
      }
      const dedupeKey = `${sessionId}:${clientRequestId}`;
      const existing = promptAckCache.get(dedupeKey);
      if (existing && existing.expiresAtMs > now()) {
        return { ...existing.ack, deduplicated: true };
      }
      const value = await callHarnessSessionRpc(
        ctx, 'session.prompt', { args: { request: normalizedReq } }, 'SESSION_PROMPT_FAILED', 'session/prompt failed',
      );
      const ack = {
        ...(isPlainObject(value) ? value : {}),
        accepted: true, deduplicated: false, clientRequestId, sessionId,
        remotePermissionPresetCap: REMOTE_PERMISSION_PRESET_CAP,
        ...(capped.capped ? { permissionPresetCapped: true } : {}),
        turn_ack: { accepted: true, clientRequestId, sessionId, receivedAtMs: now() },
      };
      storePromptAck(dedupeKey, ack);
      return ack;
    },

    'host.session.cancel': async (params, request) => {
      const ctx = assertTripleGate(request);
      const inner = unwrapSessionRequestParams(params);
      assertSessionAllowed(ctx, firstCleanStr([inner.sessionId, params.sessionId]));
      return await callHarnessSessionRpc(ctx, 'session.cancel', params, 'SESSION_CANCEL_FAILED', 'session/cancel failed');
    },

    'host.events.result': async (params, request) => {
      const ctx = assertTripleGate(request);
      if (typeof ctx.forwardRemoteApprovalDecision !== 'function') {
        throw createCloudError('HARNESS_UNAVAILABLE', 'Remote approval bridge is unavailable');
      }
      const inner = unwrapSessionRequestParams(params);
      const eventId = firstCleanStr([inner.eventId, params.eventId]);
      if (!eventId) throw createCloudError('VALIDATION_ERROR', 'host.events.result requires eventId');
      const outcome = isPlainObject(inner.outcome) ? inner.outcome : (isPlainObject(params.outcome) ? params.outcome : null);
      if (!outcome) throw createCloudError('VALIDATION_ERROR', 'host.events.result requires outcome object');
      assertApprovalSessionAllowed(ctx, eventId, firstCleanStr([inner.sessionId, inner.agentId, params.sessionId, params.agentId]));
      return await ctx.forwardRemoteApprovalDecision({
        eventId,
        clientId: firstCleanStr([inner.clientId, params.clientId]) || undefined,
        outcome,
        action: firstCleanStr([inner.action, params.action]) || undefined,
        actorUserId: firstCleanStr([request?.actorUserId, inner.actorUserId, params.actorUserId]) || undefined,
        peerMachineId: firstCleanStr([inner.peerMachineId, params.peerMachineId, request?.peerMachineId]) || undefined,
      });
    },

    'host.dshBots.read': async (params, request) => {
      const ctx = assertTripleGate(request);
      return await handleDshBotsRpc(ctx, cleanStr(params.method || params.args?.method), isPlainObject(params.params) ? params.params : (isPlainObject(params.args?.params) ? params.args.params : {}), false);
    },

    'host.dshBots.mutate': async (params, request) => {
      const ctx = assertTripleGate(request);
      return await handleDshBotsRpc(ctx, cleanStr(params.method || params.args?.method), isPlainObject(params.params) ? params.params : (isPlainObject(params.args?.params) ? params.args.params : {}), true);
    },
  };

  return { handlers, buildOwnerLiveShareContext, assertTripleGate };
}

module.exports = {
  isCloudShareRpcMethod,
  createCloudShareDispatchHandlers,
};
