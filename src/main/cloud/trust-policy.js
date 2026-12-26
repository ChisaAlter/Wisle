'use strict';

/**
 * Inbound device-tunnel permission tiers (`read-only` / `run` / `computer-use`),
 * sensitive path barriers, and 30-day `standing-grant` validation/matching.
 */

const path = require('node:path');
const { constantTimeEqual } = require('../../shared/secret');
const { isPathInside } = require('../workspace-authority');
const { createCloudError, errorCodeOf, isPlainObject, normalizeNonEmptyId, sha256Base64Url } = require('./crypto-envelope');
const { verifyRequestPackPaths } = require('./handoff-git');
const { hasSensitivePathSegment, isSensitiveSecretPath } = require('./secret-file-barrier');

const MAX_STANDING_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OWNER_LIVE_SHARE_ATTESTATION_SCHEME = 'wisle-owner-live-share-run-v1';

const OWNER_LIVE_SHARE_RUN_METHODS = Object.freeze(new Set([
  'host.session.create',
  'host.session.ensureBlank',
  'host.session.prompt',
  'host.session.cancel',
  'host.session.rename',
  'host.session.selectModel',
  'host.workspace.pinSession',
  'host.workspace.unpinSession',
  'host.workspace.archiveSession',
  'host.workspace.unarchiveSession',
  'host.sessionStatus.mark',
  'host.events.result',
  'host.dshBots.mutate',
]));

const READ_ONLY_METHODS = new Set([
  'drive_status', 'folder_browse', 'fs.stat', 'fs.list', 'fs.read', 'fs.readImage',
  'git.status', 'git.diff', 'git.log', 'git.branch_list',
  'worktree_list', 'handoff_probe', 'dev_loop_status', 'ports.list',
  'host.session.page', 'host.session.projections', 'host.session.catalog',
  'host.workspaceFiles.list', 'host.workspaceFiles.stat', 'host.workspaceFiles.read',
  'host.workspaceFiles.readImage', 'host.workspaceFiles.changes', 'host.dshBots.read',
]);

const RUN_METHODS = new Set([
  'fs.write', 'fs.delete', 'subprocess.exec', 'subprocess.kill',
  'pty.spawn', 'pty.write', 'pty.resize', 'pty.kill',
  'worktree_ensure', 'worktree_archive', 'worktree_restore', 'worktree_delete',
  'handoff_capture', 'handoff_restore', 'handoff_release',
  'dev_loop_start', 'dev_loop_stop', 'ports.forward', 'ports.close',
  'git.commit', 'git.checkout', 'git.stage_patch', 'git.unstage_patch',
  'host.session.create', 'host.session.ensureBlank', 'host.session.prompt', 'host.session.cancel',
  'host.session.rename', 'host.session.selectModel',
  'host.workspace.pinSession', 'host.workspace.unpinSession',
  'host.workspace.archiveSession', 'host.workspace.unarchiveSession',
  'host.sessionStatus.mark',
  'host.events.result', 'host.dshBots.mutate',
]);

const COMPUTER_USE_METHODS = new Set([
  'account.remote', 'screen.capture', 'screen.record',
  'input.mouse', 'input.keyboard', 'window.focus',
]);

const SUBPROCESS_COMMAND_METHODS = new Set(['subprocess.exec', 'dev_loop_start']);

const TIER_RANK = Object.freeze({
  'read-only': 1,
  run: 2,
  'computer-use': 3,
});

const SHELL_CHAINING_RE = /[;|&`$\r\n<>]/;

/**
 * @typedef {'read-only' | 'run' | 'computer-use' | 'unknown'} PermissionTier
 */

/**
 * @typedef {object} StandingGrantRecord
 * @property {string} grantId
 * @property {string} [remoteGrantId]
 * @property {string} [workspacePath]
 * @property {string} [label]
 * @property {string} spaceId
 * @property {string} botId
 * @property {string | null} deviceId
 * @property {string} logicalRepoKey
 * @property {'read-only' | 'run'} allowedTier
 * @property {string[]} toolAllowlist
 * @property {string[]} pathPrefixes
 * @property {string[]} commandPrefixes
 * @property {number} createdAtMs
 * @property {number} expiresAtMs
 * @property {number | null} revokedAtMs
 * @property {{ scheme: string, issuedAtMs: number, nonce: string, trustMode: string, digest: string } | null} localAttestation
 */

/**
 * Classify an inbound RPC method into its authoritative security tier.
 * Unknown methods always return `'unknown'` and are denied fail-closed.
 * @param {unknown} method
 * @returns {PermissionTier}
 */
function classifyInboundAction(method) {
  if (typeof method !== 'string' || !method.trim()) return 'unknown';
  const name = method.trim();
  if (READ_ONLY_METHODS.has(name)) return 'read-only';
  if (RUN_METHODS.has(name)) return 'run';
  if (COMPUTER_USE_METHODS.has(name)) return 'computer-use';
  return 'unknown';
}

/**
 * True when caller supplied a lower tier than the method's authoritative tier.
 * @param {unknown} claimedTier
 * @param {PermissionTier} canonicalTier
 * @returns {boolean}
 */
function isTierSpoofed(claimedTier, canonicalTier) {
  if (claimedTier === undefined || claimedTier === null || claimedTier === '') {
    return false;
  }
  if (typeof claimedTier !== 'string') return true;
  if (canonicalTier === 'unknown') return true;
  if (!Object.prototype.hasOwnProperty.call(TIER_RANK, claimedTier)) return true;
  const claimedRank = TIER_RANK[/** @type {keyof typeof TIER_RANK} */ (claimedTier)];
  const canonicalRank = TIER_RANK[canonicalTier];
  return claimedRank < canonicalRank;
}

/**
 * Normalize a relative prefix inside a workspace (returns `'.'` or `'a/b'`).
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeRelativePrefix(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return '.';
  if (cleaned === '*' || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null;
  const parts = cleaned.split('/');
  if (parts.some((seg) => seg === '..' || seg === '.' || seg === '')) return null;
  return parts.join('/');
}

/**
 * Validate a string array of non-wildcard scope prefixes.
 * @param {unknown} input
 * @param {(val: unknown) => string | null} normalizer
 * @returns {string[]}
 */
function sanitizePrefixList(input, normalizer) {
  if (!Array.isArray(input)) return [];
  /** @type {string[]} */
  const out = [];
  for (const item of input) {
    const normalized = normalizer(item);
    if (!normalized) {
      throw createCloudError('VALIDATION_ERROR', `Invalid or wildcard standing-grant prefix: ${String(item)}`);
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeCommandPrefix(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || SHELL_CHAINING_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Validate tool allowlist for a standing grant: non-empty, no wildcards, and
 * every tool must stay within `allowedTier`.
 * @param {unknown} tools
 * @param {'read-only' | 'run'} allowedTier
 * @returns {string[]}
 */
function validateStandingGrantTools(tools, allowedTier) {
  if (!Array.isArray(tools) || tools.length === 0) {
    throw createCloudError('VALIDATION_ERROR', 'standing-grant toolAllowlist must be a non-empty array');
  }
  const maxRank = TIER_RANK[allowedTier];
  /** @type {string[]} */
  const out = [];
  for (const raw of tools) {
    if (typeof raw !== 'string' || raw.trim() === '*' || !raw.trim()) {
      throw createCloudError('VALIDATION_ERROR', 'standing-grant forbids wildcard or empty tools');
    }
    const tool = raw.trim();
    const tier = classifyInboundAction(tool);
    if (tier === 'unknown' || tier === 'computer-use' || TIER_RANK[tier] > maxRank) {
      throw createCloudError(
        'FORBIDDEN_STANDING_GRANT_TOOL',
        `Tool "${tool}" (${tier}) exceeds standing-grant allowedTier "${allowedTier}"`,
      );
    }
    if (!out.includes(tool)) out.push(tool);
  }
  return out;
}

/**
 * Extract optional trimmed string field from a plain object.
 * @param {unknown} value
 * @returns {string}
 */
function optionalFieldString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * Resolve and validate standing-grant `createdAtMs` and `ttlMs` (strictly `<= 30 days`).
 * @param {Record<string, unknown>} input
 * @param {number} currentMs
 * @returns {{ createdAtMs: number, expiresAtMs: number }}
 */
function resolveStandingGrantWindow(input, currentMs) {
  const createdAtMs = typeof input.createdAtMs === 'number' && Number.isFinite(input.createdAtMs)
    ? Math.trunc(input.createdAtMs)
    : currentMs;
  let ttlMs = 0;
  if (typeof input.expiresAtMs === 'number' && Number.isFinite(input.expiresAtMs)) {
    ttlMs = Math.trunc(input.expiresAtMs) - createdAtMs;
  } else if (typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs)) {
    ttlMs = Math.trunc(input.ttlMs);
  }
  if (ttlMs <= 0 || ttlMs > MAX_STANDING_GRANT_TTL_MS) {
    throw createCloudError(
      'STANDING_GRANT_TTL_EXCEEDED',
      `standing-grant lifetime must be > 0 and <= 30 days (${MAX_STANDING_GRANT_TTL_MS}ms)`,
    );
  }
  return { createdAtMs, expiresAtMs: createdAtMs + ttlMs };
}

/**
 * Validate and normalize a candidate standing grant against 30-day & tier rules.
 * @param {unknown} input
 * @param {number} currentMs
 * @returns {Omit<StandingGrantRecord, 'localAttestation'>}
 */
function buildValidatedStandingGrant(input, currentMs) {
  if (!isPlainObject(input)) {
    throw createCloudError('VALIDATION_ERROR', 'standing-grant must be an object');
  }
  const allowedTier = input.allowedTier;
  if (allowedTier === 'computer-use') {
    throw createCloudError('FORBIDDEN_STANDING_GRANT_TIER', 'standing-grant is strictly forbidden for computer-use');
  }
  if (allowedTier !== 'read-only' && allowedTier !== 'run') {
    throw createCloudError('VALIDATION_ERROR', `Invalid standing-grant allowedTier: ${String(allowedTier)}`);
  }
  const spaceId = normalizeNonEmptyId(input.spaceId, 'spaceId', 256);
  const botId = normalizeNonEmptyId(input.botId, 'botId', 256);
  const deviceId = optionalFieldString(input.deviceId) || null;
  const logicalRepoKey = optionalFieldString(input.logicalRepoKey);
  const toolAllowlist = validateStandingGrantTools(input.toolAllowlist, allowedTier);
  const pathPrefixes = sanitizePrefixList(input.pathPrefixes, normalizeRelativePrefix);
  const commandPrefixes = sanitizePrefixList(input.commandPrefixes, normalizeCommandPrefix);
  const allowsSubprocessCommand = toolAllowlist.some((tool) => SUBPROCESS_COMMAND_METHODS.has(tool));
  if (allowsSubprocessCommand && commandPrefixes.length === 0) {
    throw createCloudError(
      'VALIDATION_ERROR',
      'standing-grant allowing subprocess.exec or dev_loop_start must scope commandPrefixes',
    );
  }
  if (allowedTier === 'run' && !logicalRepoKey && pathPrefixes.length === 0 && commandPrefixes.length === 0) {
    throw createCloudError(
      'VALIDATION_ERROR',
      'run-tier standing-grant must scope logicalRepoKey, pathPrefixes, or commandPrefixes',
    );
  }
  const window = resolveStandingGrantWindow(input, currentMs);
  return {
    grantId: optionalFieldString(input.grantId),
    ...(optionalFieldString(input.workspacePath) ? { workspacePath: optionalFieldString(input.workspacePath) } : {}),
    ...(optionalFieldString(input.label) ? { label: optionalFieldString(input.label) } : {}),
    spaceId,
    botId,
    deviceId,
    logicalRepoKey,
    allowedTier,
    toolAllowlist,
    pathPrefixes,
    commandPrefixes,
    createdAtMs: window.createdAtMs,
    expiresAtMs: window.expiresAtMs,
    revokedAtMs: null,
  };
}

/**
 * Validate a stored standing grant record during load / runtime matching.
 * @param {unknown} raw
 * @param {number} currentMs
 * @returns {StandingGrantRecord | null}
 */
function parseActiveStandingGrant(raw, currentMs) {
  if (!isPlainObject(raw)) return null;
  if (raw.revokedAtMs !== null && raw.revokedAtMs !== undefined) return null;
  try {
    const validated = buildValidatedStandingGrant(raw, currentMs);
    if (!validated.grantId) return null;
    if (validated.expiresAtMs <= currentMs) return null;
    const attestation = isPlainObject(raw.localAttestation)
      ? {
        scheme: String(raw.localAttestation.scheme || ''),
        issuedAtMs: Number(raw.localAttestation.issuedAtMs || 0),
        nonce: String(raw.localAttestation.nonce || ''),
        trustMode: String(raw.localAttestation.trustMode || ''),
        digest: String(raw.localAttestation.digest || ''),
      }
      : null;
    if (!attestation || !attestation.digest || !attestation.nonce) return null;
    const remoteGrantId = optionalFieldString(raw.remoteGrantId);
    return { ...validated, ...(remoteGrantId ? { remoteGrantId } : {}), localAttestation: attestation };
  } catch {
    // Malformed, expired, >30d, or disallowed-tier grants are dropped fail-closed.
    return null;
  }
}

/**
 * True if `candidateCommand` safely starts with one of `prefixes` without shell chaining.
 * @param {string} candidateCommand
 * @param {string[]} prefixes
 * @returns {boolean}
 */
function matchesCommandPrefixes(candidateCommand, prefixes) {
  const cmd = candidateCommand.trim();
  if (!cmd || SHELL_CHAINING_RE.test(cmd)) return false;
  return prefixes.some((prefix) => cmd === prefix || cmd.startsWith(`${prefix} `));
}

/**
 * True if `candidateRelPath` is inside one of `prefixes`.
 * @param {string} candidateRelPath
 * @param {string[]} prefixes
 * @returns {boolean}
 */
function matchesPathPrefixes(candidateRelPath, prefixes) {
  const rel = normalizeRelativePrefix(candidateRelPath);
  if (!rel) return false;
  return prefixes.some((prefix) => prefix === '.' || rel === prefix || rel.startsWith(`${prefix}/`));
}

/**
 * Check whether request relativePath, additional workspace/target paths, and any
 * workspace-located pack paths stay within the standing grant's `pathPrefixes`.
 * @param {{
 *   relativePath?: string,
 *   additionalRelativePaths?: string[],
 *   additionalPathOutsideCwd?: boolean,
 *   packRelativePaths?: string[],
 *   packPathOutsideCwd?: boolean,
 * }} request
 * @param {string[]} pathPrefixes
 * @returns {boolean}
 */
function matchesGrantPathScope(request, pathPrefixes) {
  if (pathPrefixes.length === 0) return true;
  if (!matchesPathPrefixes(request.relativePath || '.', pathPrefixes)) return false;
  if (request.packPathOutsideCwd || request.additionalPathOutsideCwd) return false;
  if (
    Array.isArray(request.additionalRelativePaths)
    && !request.additionalRelativePaths.every((extraRel) => matchesPathPrefixes(extraRel, pathPrefixes))
  ) {
    return false;
  }
  if (Array.isArray(request.packRelativePaths)) {
    return request.packRelativePaths.every((packRel) => matchesPathPrefixes(packRel, pathPrefixes));
  }
  return true;
}

/**
 * Check whether a single grant satisfies lifetime, identity, tool, and scope checks.
 * @param {StandingGrantRecord} grant
 * @param {{
 *   method: string,
 *   spaceId?: string,
 *   botId?: string,
 *   deviceId?: string,
 *   logicalRepoKey?: string,
 *   workspacePath?: string,
 *   relativePath?: string,
 *   additionalRelativePaths?: string[],
 *   additionalPathOutsideCwd?: boolean,
 *   packRelativePaths?: string[],
 *   packPathOutsideCwd?: boolean,
 *   command?: string,
 * }} request
 * @param {number} maxRank
 * @param {number} currentMs
 * @returns {boolean}
 */
function doesGrantAuthorizeRequest(grant, request, maxRank, currentMs) {
  const withinTtl = grant.revokedAtMs === null
    && (grant.expiresAtMs - grant.createdAtMs) <= MAX_STANDING_GRANT_TTL_MS
    && grant.expiresAtMs > currentMs;
  if (!withinTtl) return false;
  if (TIER_RANK[grant.allowedTier] < maxRank || !grant.toolAllowlist.includes(request.method)) return false;
  if (grant.spaceId !== request.spaceId || grant.botId !== request.botId) return false;
  if (grant.deviceId && grant.deviceId !== request.deviceId) return false;
  if (grant.logicalRepoKey && grant.logicalRepoKey !== request.logicalRepoKey) return false;
  if (grant.workspacePath && grant.workspacePath !== request.workspacePath) return false;
  if (!matchesGrantPathScope(request, grant.pathPrefixes)) return false;
  if (grant.commandPrefixes.length > 0 && !matchesCommandPrefixes(request.command || '', grant.commandPrefixes)) return false;
  return true;
}

/**
 * Check whether an active standing grant authorizes a `run` or `read-only` request.
 * @param {StandingGrantRecord[]} grants
 * @param {{
 *   method: string,
 *   spaceId?: string,
 *   botId?: string,
 *   deviceId?: string,
 *   logicalRepoKey?: string,
 *   workspacePath?: string,
 *   relativePath?: string,
 *   additionalRelativePaths?: string[],
 *   additionalPathOutsideCwd?: boolean,
 *   packRelativePaths?: string[],
 *   packPathOutsideCwd?: boolean,
 *   command?: string,
 * }} request
 * @param {PermissionTier} canonicalTier
 * @param {number} currentMs
 * @returns {StandingGrantRecord | null}
 */
function findMatchingStandingGrant(grants, request, canonicalTier, currentMs) {
  if (canonicalTier !== 'read-only' && canonicalTier !== 'run') return null;
  const maxRank = TIER_RANK[canonicalTier];
  for (const grant of grants) {
    if (doesGrantAuthorizeRequest(grant, request, maxRank, currentMs)) return grant;
  }
  return null;
}

/**
 * @typedef {{
 *   version: number, kind: 'owner-live-share-run', grantId: string,
 *   spaceId: string | null, userId: string | null, machineId: string | null,
 *   allowedMethods: string[], issuedAtMs: number, revokedAtMs: number | null,
 *   localAttestation: { scheme: string, issuedAtMs: number, nonce: string, trustMode: string, digest: string },
 * }} OwnerLiveShareRunGrantRecord
 * @typedef {{
 *   cloudShareEnabled: boolean, isAccountHubSpace: boolean, isSameOwnerActor: boolean,
 *   spaceId?: string, accountHubSpaceId?: string, actorUserId?: string, ownerUserId?: string, machineId?: string,
 * }} OwnerLiveShareContext
 */

/** @param {unknown} method @returns {boolean} */
function isOwnerLiveShareRunMethod(method) {
  return typeof method === 'string' && OWNER_LIVE_SHARE_RUN_METHODS.has(method.trim());
}

/** @param {unknown} rawMethods @returns {string[]} */
function validateOwnerLiveShareRunMethods(rawMethods) {
  if (rawMethods === undefined) return [...OWNER_LIVE_SHARE_RUN_METHODS];
  if (!Array.isArray(rawMethods) || rawMethods.length === 0) {
    throw createCloudError('VALIDATION_ERROR', 'owner-live-share-run grant allowedMethods must be a non-empty array');
  }
  /** @type {string[]} */
  const out = [];
  for (const item of rawMethods) {
    if (!isOwnerLiveShareRunMethod(item)) {
      throw createCloudError('FORBIDDEN_OWNER_LIVE_SHARE_METHOD', `Method "${String(item)}" is forbidden in Owner Live-Share Run Grant`);
    }
    const clean = /** @type {string} */ (item).trim();
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** @param {Omit<OwnerLiveShareRunGrantRecord, 'localAttestation'>} grant @param {{ nonce: string, issuedAtMs: number, trustMode: string }} meta */
function computeOwnerLiveShareGrantDigest(grant, meta) {
  return sha256Base64Url(JSON.stringify({
    version: grant.version, kind: grant.kind, grantId: grant.grantId,
    spaceId: grant.spaceId, userId: grant.userId, machineId: grant.machineId,
    allowedMethods: grant.allowedMethods, issuedAtMs: grant.issuedAtMs,
    nonce: meta.nonce, attestationIssuedAtMs: meta.issuedAtMs, trustMode: meta.trustMode,
  }));
}

/** @param {unknown} input @param {number} currentMs @returns {Omit<OwnerLiveShareRunGrantRecord, 'localAttestation'>} */
function buildValidatedOwnerLiveShareRunGrant(input, currentMs) {
  const safeInput = input === undefined || input === null ? {} : input;
  if (!isPlainObject(safeInput)) {
    throw createCloudError('VALIDATION_ERROR', 'owner-live-share-run grant input must be an object');
  }
  const issuedAtMs = typeof safeInput.issuedAtMs === 'number' && Number.isFinite(safeInput.issuedAtMs) && safeInput.issuedAtMs > 0
    ? Math.trunc(safeInput.issuedAtMs)
    : currentMs;
  return {
    version: 1,
    kind: 'owner-live-share-run',
    grantId: optionalFieldString(safeInput.grantId),
    spaceId: optionalFieldString(safeInput.spaceId) || null,
    userId: optionalFieldString(safeInput.userId) || null,
    machineId: optionalFieldString(safeInput.machineId) || null,
    allowedMethods: validateOwnerLiveShareRunMethods(safeInput.allowedMethods),
    issuedAtMs,
    revokedAtMs: null,
  };
}

/** @param {unknown} raw @returns {OwnerLiveShareRunGrantRecord | null} */
function parseActiveOwnerLiveShareRunGrant(raw) {
  if (!isPlainObject(raw) || raw.version !== 1 || raw.kind !== 'owner-live-share-run') return null;
  if (raw.revokedAtMs !== null && raw.revokedAtMs !== undefined) return null;
  try {
    const validated = buildValidatedOwnerLiveShareRunGrant(raw, 0);
    if (!validated.grantId || validated.issuedAtMs <= 0 || !isPlainObject(raw.localAttestation)) return null;
    const att = raw.localAttestation;
    const scheme = optionalFieldString(att.scheme);
    const nonce = optionalFieldString(att.nonce);
    const trustMode = optionalFieldString(att.trustMode);
    const digest = optionalFieldString(att.digest);
    const issuedAtMs = typeof att.issuedAtMs === 'number' && Number.isFinite(att.issuedAtMs) ? Math.trunc(att.issuedAtMs) : 0;
    if (scheme !== OWNER_LIVE_SHARE_ATTESTATION_SCHEME || !nonce || !trustMode || !digest || issuedAtMs <= 0) return null;
    if (!constantTimeEqual(digest, computeOwnerLiveShareGrantDigest(validated, { nonce, issuedAtMs, trustMode }))) return null;
    return { ...validated, localAttestation: { scheme, issuedAtMs, nonce, trustMode, digest } };
  } catch {
    return null;
  }
}

/** @param {unknown} ctx @returns {ctx is OwnerLiveShareContext} */
function isValidOwnerLiveShareContext(ctx) {
  if (!isPlainObject(ctx)) return false;
  if (ctx.cloudShareEnabled !== true || ctx.isAccountHubSpace !== true || ctx.isSameOwnerActor !== true) return false;
  const spaceId = optionalFieldString(ctx.spaceId);
  const hubSpaceId = optionalFieldString(ctx.accountHubSpaceId);
  if (spaceId && hubSpaceId && spaceId !== hubSpaceId) return false;
  const actorUserId = optionalFieldString(ctx.actorUserId);
  const ownerUserId = optionalFieldString(ctx.ownerUserId);
  return !(actorUserId && ownerUserId && actorUserId !== ownerUserId);
}

/** @param {OwnerLiveShareRunGrantRecord | null | undefined} grant @param {Record<string, unknown>} request @param {unknown} ownerLiveShareContext */
function doesOwnerLiveShareGrantAuthorize(grant, request, ownerLiveShareContext) {
  if (!grant || grant.revokedAtMs !== null || !isValidOwnerLiveShareContext(ownerLiveShareContext)) return false;
  if (!isOwnerLiveShareRunMethod(request?.method)) return false;
  if (!Array.isArray(grant.allowedMethods) || !grant.allowedMethods.includes(String(request.method).trim())) return false;
  if (grant.spaceId) {
    const effectiveSpace = optionalFieldString(request.spaceId) || optionalFieldString(ownerLiveShareContext.accountHubSpaceId) || optionalFieldString(ownerLiveShareContext.spaceId);
    if (effectiveSpace !== grant.spaceId) return false;
  }
  if (grant.userId) {
    const effectiveUser = optionalFieldString(ownerLiveShareContext.ownerUserId) || optionalFieldString(ownerLiveShareContext.actorUserId) || optionalFieldString(request.actorUserId);
    if (effectiveUser !== grant.userId) return false;
  }
  const effectiveMachine = optionalFieldString(ownerLiveShareContext.machineId);
  return !(grant.machineId && effectiveMachine && effectiveMachine !== grant.machineId);
}

/** @param {string} candidatePath @returns {boolean} */
function isSensitiveUserCredentialPath(candidatePath) {
  return isSensitiveSecretPath(candidatePath);
}

const WORKSPACE_SCOPED_PREFIXES = ['fs.', 'git.', 'worktree_', 'handoff_'];
const SCOPED_RELATIVE_ONLY_PREFIXES = ['host.workspaceFiles.', 'host.dshBots.'];

const EMPTY_PATH_CHECK_OK = Object.freeze({
  ok: /** @type {const} */ (true),
  relativePath: '.',
  additionalRelativePaths: /** @type {string[]} */ ([]),
  additionalPathOutsideCwd: false,
  packRelativePaths: /** @type {string[]} */ ([]),
  packPathOutsideCwd: false,
});

/** @param {string} method @returns {boolean} */
function requiresWorkspaceScope(method) {
  return method === 'subprocess.exec' || method === 'dev_loop_start'
    || WORKSPACE_SCOPED_PREFIXES.some((prefix) => method.startsWith(prefix));
}

/** @param {string} method @returns {boolean} */
function allowsRelativePathWithoutCwd(method) {
  return SCOPED_RELATIVE_ONLY_PREFIXES.some((prefix) => method.startsWith(prefix));
}

/** @param {unknown} value @returns {string} */
function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {string} value @returns {string} */
function normalizeComparableRelativePath(value) {
  let normalized = path.posix.normalize(value.trim().replaceAll('\\', '/'));
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized || '.';
}

/** @param {unknown} raw @param {string} failReason @returns {{ ok: true, items: unknown[] } | { ok: false, reason: string }} */
function parseOptionalPathArray(raw, failReason) {
  if (raw === undefined) return { ok: true, items: [] };
  return Array.isArray(raw) ? { ok: true, items: raw } : { ok: false, reason: failReason };
}

/** @param {() => string | null} fn @returns {{ ok: true, value: string | null } | { ok: false, code: string, reason: string }} */
function callAuthorityChecked(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    if (errorCodeOf(err) === 'EXCLUDED_LOCAL_ONLY') {
      return { ok: false, code: 'EXCLUDED_LOCAL_ONLY', reason: 'excluded-local-only' };
    }
    throw err;
  }
}

/** @param {string} reqCwd @param {string} reqPath @param {string} reqRel @param {boolean} hasExtras */
function checkFolderBrowseShortcut(reqCwd, reqPath, reqRel, hasExtras) {
  if (!reqCwd && !reqPath && !reqRel && !hasExtras) return { handled: /** @type {const} */ (true), result: EMPTY_PATH_CHECK_OK };
  if (
    (reqCwd && isSensitiveUserCredentialPath(reqCwd))
    || (reqPath && isSensitiveUserCredentialPath(reqPath))
    || (reqRel && hasSensitivePathSegment(reqRel))
  ) {
    return { handled: /** @type {const} */ (true), result: { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' } };
  }
  if (!reqCwd && reqPath && !reqRel && !hasExtras) return { handled: /** @type {const} */ (true), result: EMPTY_PATH_CHECK_OK };
  return { handled: /** @type {const} */ (false) };
}

/** @param {string} candidateRel */
function checkScopedRelativeShortcut(candidateRel) {
  if (hasSensitivePathSegment(candidateRel) || isSensitiveUserCredentialPath(candidateRel)) {
    return { handled: /** @type {const} */ (true), result: { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' } };
  }
  const normalizedRel = normalizeRelativePrefix(candidateRel);
  if (!normalizedRel) {
    return { handled: /** @type {const} */ (true), result: { ok: /** @type {const} */ (false), reason: 'path-escape-blocked' } };
  }
  return { handled: /** @type {const} */ (true), result: { ...EMPTY_PATH_CHECK_OK, relativePath: normalizedRel } };
}

/**
 * @param {string} method @param {string} reqCwd @param {string} reqPath @param {string} reqRel @param {boolean} hasExtras
 * @returns {{ handled: false } | { handled: true, result: { ok: true, relativePath: string, additionalRelativePaths: string[], additionalPathOutsideCwd: boolean, packRelativePaths: string[], packPathOutsideCwd: boolean } | { ok: false, code?: string, reason: string } }}
 */
function checkWorkspaceOptionalShortcuts(method, reqCwd, reqPath, reqRel, hasExtras) {
  if (method === 'drive_status') return { handled: true, result: EMPTY_PATH_CHECK_OK };
  if (method === 'folder_browse') return checkFolderBrowseShortcut(reqCwd, reqPath, reqRel, hasExtras);
  const hasAnyPath = Boolean(reqCwd || reqPath || reqRel || hasExtras);
  if ((method === 'fs.list' || !requiresWorkspaceScope(method)) && !hasAnyPath) {
    return { handled: true, result: EMPTY_PATH_CHECK_OK };
  }
  if (!reqCwd && !hasExtras && allowsRelativePathWithoutCwd(method)) {
    return checkScopedRelativeShortcut(reqRel || reqPath);
  }
  return { handled: false };
}

/** @param {any} authority @param {string} authorizedCwd @param {unknown[]} additionalWorkspaces @param {unknown[]} additionalTargets */
function verifyAdditionalPaths(authority, authorizedCwd, additionalWorkspaces, additionalTargets) {
  /** @type {string[]} */
  const additionalRelativePaths = [];
  let additionalPathOutsideCwd = false;
  for (const extraWs of additionalWorkspaces) {
    const trimmed = trimmedString(extraWs);
    if (trimmed && isSensitiveUserCredentialPath(trimmed)) return { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' };
    const extraRes = trimmed ? callAuthorityChecked(() => authority.resolveAuthorizedCwd(trimmed)) : { ok: /** @type {const} */ (true), value: null };
    if (!extraRes.ok) return extraRes;
    if (!extraRes.value) return { ok: /** @type {const} */ (false), reason: 'workspace-unauthorized' };
    if (isPathInside(authorizedCwd, extraRes.value)) {
      additionalRelativePaths.push(path.relative(authorizedCwd, extraRes.value).replaceAll('\\', '/') || '.');
    } else {
      additionalPathOutsideCwd = true;
    }
  }
  for (const extraTarget of additionalTargets) {
    const trimmed = trimmedString(extraTarget);
    if (trimmed && hasSensitivePathSegment(trimmed)) return { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' };
    const resolvedRes = trimmed ? callAuthorityChecked(() => authority.resolveInside(authorizedCwd, trimmed)) : { ok: /** @type {const} */ (true), value: null };
    if (!resolvedRes.ok) return resolvedRes;
    if (!resolvedRes.value) return { ok: /** @type {const} */ (false), reason: 'path-escape-blocked' };
    if (isSensitiveUserCredentialPath(resolvedRes.value)) return { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' };
    additionalRelativePaths.push(path.relative(authorizedCwd, resolvedRes.value).replaceAll('\\', '/') || '.');
  }
  return { ok: /** @type {const} */ (true), additionalRelativePaths, additionalPathOutsideCwd };
}

/** @param {any} authority @param {string} authorizedCwd @param {string} candidateRel */
function verifyPrimaryRelativeTarget(authority, authorizedCwd, candidateRel) {
  if (!candidateRel) return { ok: /** @type {const} */ (true), relativePath: '.' };
  if (hasSensitivePathSegment(candidateRel)) return { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' };
  const resolvedRes = callAuthorityChecked(() => authority.resolveInside(authorizedCwd, candidateRel));
  if (!resolvedRes.ok) return resolvedRes;
  if (!resolvedRes.value) return { ok: /** @type {const} */ (false), reason: 'path-escape-blocked' };
  if (isSensitiveUserCredentialPath(resolvedRes.value)) return { ok: /** @type {const} */ (false), reason: 'sensitive-path-blocked' };
  return { ok: /** @type {const} */ (true), relativePath: path.relative(authorizedCwd, resolvedRes.value).replaceAll('\\', '/') || '.' };
}

/** @param {string} candidate @param {PermissionTier} tier */
function checkMissingCwdFailure(candidate, tier) {
  const isSensitive = Boolean(candidate && (tier === 'read-only' || hasSensitivePathSegment(candidate)) && isSensitiveUserCredentialPath(candidate));
  return { ok: /** @type {const} */ (false), reason: isSensitive ? 'sensitive-path-blocked' : 'workspace-cwd-required' };
}

/**
 * Verify workspace/path requirements for an inbound tunnel request.
 * @param {any} authority
 * @param {Record<string, unknown>} request
 * @param {PermissionTier} tier
 * @returns {{ ok: true, workspacePath?: string, relativePath: string, additionalRelativePaths: string[], additionalPathOutsideCwd: boolean, packRelativePaths: string[], packPathOutsideCwd: boolean } | { ok: false, code?: string, reason: string }}
 */
function verifyRequestWorkspacePath(authority, request, tier) {
  const method = String(request.method || '');
  const reqPath = trimmedString(request.path);
  const reqCwd = trimmedString(request.cwd);
  const reqRel = trimmedString(request.relativePath);
  if (reqRel && reqPath && normalizeComparableRelativePath(reqRel) !== normalizeComparableRelativePath(reqPath)) {
    return { ok: false, reason: 'conflicting-target-paths' };
  }
  const extraWsCheck = parseOptionalPathArray(request.additionalWorkspaces, 'workspace-unauthorized');
  if (!extraWsCheck.ok) return extraWsCheck;
  const extraTargetCheck = parseOptionalPathArray(request.additionalTargets, 'path-escape-blocked');
  if (!extraTargetCheck.ok) return extraTargetCheck;

  const shortcut = checkWorkspaceOptionalShortcuts(method, reqCwd, reqPath, reqRel, extraWsCheck.items.length > 0 || extraTargetCheck.items.length > 0);
  if (shortcut.handled) return shortcut.result;
  if (!reqCwd) return checkMissingCwdFailure(reqPath || reqRel, tier);
  if (isSensitiveUserCredentialPath(reqCwd)) return { ok: false, reason: 'sensitive-path-blocked' };

  const cwdRes = callAuthorityChecked(() => authority.resolveAuthorizedCwd(reqCwd));
  if (!cwdRes.ok) return cwdRes;
  if (!cwdRes.value) return { ok: false, reason: 'workspace-unauthorized' };

  const relCheck = verifyPrimaryRelativeTarget(authority, cwdRes.value, reqRel || reqPath);
  if (!relCheck.ok) return relCheck;
  const extrasCheck = verifyAdditionalPaths(authority, cwdRes.value, extraWsCheck.items, extraTargetCheck.items);
  if (!extrasCheck.ok) return extrasCheck;

  const packCandidates = [trimmedString(request.packPath), trimmedString(request.packOutPath)].filter(Boolean);
  if (packCandidates.some((candidate) => isSensitiveUserCredentialPath(candidate))) {
    return { ok: false, reason: 'sensitive-path-blocked' };
  }
  const packCheck = packCandidates.length > 0
    ? verifyRequestPackPaths(authority.authorizedRoots(), cwdRes.value, packCandidates)
    : { ok: /** @type {const} */ (true), packRelativePaths: /** @type {string[]} */ ([]), packPathOutsideCwd: false };
  if (!packCheck.ok) return packCheck;
  return {
    ok: true,
    workspacePath: cwdRes.value,
    relativePath: relCheck.relativePath,
    additionalRelativePaths: extrasCheck.additionalRelativePaths,
    additionalPathOutsideCwd: extrasCheck.additionalPathOutsideCwd,
    packRelativePaths: packCheck.packRelativePaths,
    packPathOutsideCwd: packCheck.packPathOutsideCwd,
  };
}

module.exports = {
  MAX_STANDING_GRANT_TTL_MS,
  OWNER_LIVE_SHARE_ATTESTATION_SCHEME,
  OWNER_LIVE_SHARE_RUN_METHODS,
  READ_ONLY_METHODS,
  classifyInboundAction,
  isTierSpoofed,
  computeOwnerLiveShareGrantDigest,
  buildValidatedOwnerLiveShareRunGrant,
  parseActiveOwnerLiveShareRunGrant,
  doesOwnerLiveShareGrantAuthorize,
  verifyRequestWorkspacePath,
  buildValidatedStandingGrant,
  parseActiveStandingGrant,
  findMatchingStandingGrant,
};
