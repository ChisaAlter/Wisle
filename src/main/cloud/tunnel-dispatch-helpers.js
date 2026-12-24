'use strict';

const path = require('node:path');
const { hasGitDirSegment } = require('../workspace-authority');
const { createCloudError, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');

const PACK_PATH_METHODS = new Set(['handoff_release', 'handoff_restore', 'worktree_restore', 'handoff_capture']);
const ADMISSION_READ_ONLY_METHODS = new Set([
  'drive_status', 'folder_browse', 'fs.list', 'fs.stat', 'fs.read', 'fs.readImage',
  'git.status', 'git.diff', 'git.log', 'git.branch_list',
  'worktree_list', 'handoff_probe', 'dev_loop_status', 'ports.list', 'lease.heartbeat',
  'host.session.page', 'host.session.projections', 'host.session.catalog',
  'host.workspaceFiles.list', 'host.workspaceFiles.stat', 'host.workspaceFiles.read',
  'host.workspaceFiles.readImage', 'host.workspaceFiles.changes', 'host.dshBots.read',
]);
const COMMAND_EXEC_METHODS = new Set([
  'subprocess.exec', 'dev_loop_start', 'verify', 'exec', 'worker.verify', 'ssh.worker.verify',
]);

const SHELL_BINARIES = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'sh', 'sh.exe', 'bash', 'bash.exe', 'zsh', 'zsh.exe', 'dash', 'dash.exe',
  'ash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'busybox', 'env', 'nohup', 'nice', 'timeout', 'stdbuf', 'setsid', 'xargs',
  'wsl', 'wsl.exe', 'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe', 'git-bash.exe',
]);

/**
 * Validate executable and argument array for `subprocess.exec` and `dev_loop_start`.
 * Disallows raw shell executables and non-string entries so arguments cannot break out via shell interpolation.
 * @param {unknown} rawCommand
 * @param {unknown} rawArgs
 * @returns {{ command: string, args: string[], argv: string[], commandLine: string }}
 */
function parseSafeCommandSpec(rawCommand, rawArgs) {
  const command = normalizeNonEmptyId(rawCommand, 'command', 512);
  if (/[\0\r\n;|&$`<>]/.test(command)) {
    throw createCloudError('VALIDATION_ERROR', 'command contains unsafe characters');
  }
  const baseExe = path.posix.basename(command.replaceAll('\\', '/')).toLowerCase();
  if (SHELL_BINARIES.has(baseExe)) {
    throw createCloudError('VALIDATION_ERROR', `Direct shell invocation is forbidden: ${baseExe}`);
  }
  if (rawArgs !== undefined && !Array.isArray(rawArgs)) {
    throw createCloudError('VALIDATION_ERROR', 'args must be an array of strings');
  }
  /** @type {string[]} */
  const args = [];
  for (const item of rawArgs || []) {
    if (typeof item !== 'string' || /[\0\r\n]/.test(item)) {
      throw createCloudError('VALIDATION_ERROR', 'Each subprocess argument must be a clean string');
    }
    args.push(item);
  }
  const argv = [command, ...args];
  return { command, args, argv, commandLine: argv.join(' ') };
}

/**
 * Parse a structured command invocation (`argv[]` or `{ command, args }`), rejecting raw shell strings.
 * @param {Record<string, any>} params
 * @returns {{ command: string, args: string[], argv: string[], commandLine: string }}
 */
function parseStructuredArgv(params) {
  if (!isPlainObject(params)) {
    throw createCloudError('VALIDATION_ERROR', 'command params must be an object');
  }
  if (params.shell === true || typeof params.shell === 'string') {
    throw createCloudError('VALIDATION_ERROR', 'shell execution is forbidden; pass structured argv[]');
  }
  if (typeof params.commandLine === 'string' && params.commandLine.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'raw commandLine string is forbidden; pass structured argv[]');
  }
  if (Array.isArray(params.argv)) {
    if (params.argv.length === 0) {
      throw createCloudError('VALIDATION_ERROR', 'argv must be a non-empty string array');
    }
    const [cmd, ...rest] = params.argv;
    return parseSafeCommandSpec(cmd, rest);
  }
  if (typeof params.command === 'string' && params.command.trim()) {
    if (/\s/.test(params.command.trim())) {
      throw createCloudError('VALIDATION_ERROR', 'command must be a bare executable without shell whitespace; use argv[]');
    }
    return parseSafeCommandSpec(params.command, params.args);
  }
  throw createCloudError('VALIDATION_ERROR', 'structured argv[] is required for command execution');
}

/**
 * Normalize a relative path prefix or target path into POSIX slash form, rejecting traversal/absolute paths.
 * @param {unknown} rawPath
 * @param {string} fieldName
 * @returns {string}
 */
function normalizeSafeRelativePath(rawPath, fieldName) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw createCloudError('VALIDATION_ERROR', `${fieldName} must be a non-empty relative path`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0') || trimmed.includes(':')) {
    throw createCloudError('PATH_PREFIX_DENIED', `${fieldName} contains forbidden path syntax`);
  }
  const normalized = trimmed.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.startsWith('//')) {
    throw createCloudError('PATH_PREFIX_DENIED', `${fieldName} must be a relative path`);
  }
  const segments = normalized.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (segments.some((seg) => seg === '..')) {
    throw createCloudError('PATH_PREFIX_DENIED', `${fieldName} must not contain path traversal`);
  }
  return segments.join('/');
}

/**
 * Enforce `pathPrefixes` restriction on relative paths inside RPC `params`.
 * Empty `pathPrefixes: []` rejects any path-bearing params (fail-closed) while allowing pathless params.
 * @param {Record<string, any>} params
 * @param {unknown} rawPrefixes
 */
function assertPathPrefixesAllowed(params, rawPrefixes) {
  if (rawPrefixes === undefined || rawPrefixes === null) return;
  if (!Array.isArray(rawPrefixes)) {
    throw createCloudError('PATH_PREFIX_DENIED', 'pathPrefixes must be an array when specified');
  }
  const candidateKeys = ['targetPath', 'filePath', 'relativePath', 'path', 'subPath'];
  const presentKeys = candidateKeys.filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '');
  if (rawPrefixes.length === 0) {
    if (presentKeys.length > 0) {
      throw createCloudError('PATH_PREFIX_DENIED', 'pathPrefixes is empty; path access is denied');
    }
    return;
  }
  const prefixes = rawPrefixes.map((p) => normalizeSafeRelativePath(p, 'pathPrefixes[]'));
  for (const key of presentKeys) {
    const rel = normalizeSafeRelativePath(params[key], key);
    const matched = prefixes.some((prefix) => prefix === '' || rel === prefix || rel.startsWith(`${prefix}/`));
    if (!matched) {
      throw createCloudError('PATH_PREFIX_DENIED', `Path "${rel}" is outside allowed pathPrefixes`);
    }
  }
}

/**
 * Validate `commandPrefixes` entries themselves (valid non-empty tokens, no shell binary or metachars).
 * @param {unknown} rawCommandPrefixes
 * @returns {string[][]}
 */
function validateCommandPrefixesSpec(rawCommandPrefixes) {
  if (!Array.isArray(rawCommandPrefixes)) {
    throw createCloudError('VALIDATION_ERROR', 'commandPrefixes must be an array when specified');
  }
  /** @type {string[][]} */
  const normalized = [];
  for (const entry of rawCommandPrefixes) {
    const tokens = normalizeCommandPrefixTokens(entry);
    const spec = parseSafeCommandSpec(tokens[0], tokens.slice(1));
    normalized.push(spec.argv);
  }
  return normalized;
}

/**
 * True when `params` carries any command execution field (`argv`, `command`, `args`, `commandLine`, `shell`).
 * @param {Record<string, any>} params
 * @returns {boolean}
 */
function hasCommandExecutionParams(params) {
  return params.argv !== undefined
    || params.command !== undefined
    || params.args !== undefined
    || params.commandLine !== undefined
    || params.shell !== undefined;
}

/**
 * Normalize one command prefix entry (string or string[]) into token list.
 * @param {unknown} entry
 * @returns {string[]}
 */
function normalizeCommandPrefixTokens(entry) {
  if (Array.isArray(entry)) {
    const tokens = entry.map((t) => String(t || '').trim()).filter(Boolean);
    if (tokens.length === 0) throw createCloudError('VALIDATION_ERROR', 'Empty commandPrefixes entry');
    return tokens;
  }
  if (typeof entry === 'string' && entry.trim()) {
    return entry.trim().split(/\s+/).filter(Boolean);
  }
  throw createCloudError('VALIDATION_ERROR', 'Invalid commandPrefixes entry');
}

/**
 * True when an executable token carries any directory separator or drive qualifier.
 * @param {string} token
 * @returns {boolean}
 */
function hasExecutablePathQualifier(token) {
  return token.includes('/') || token.includes('\\') || token.includes(':');
}

/**
 * Normalize a path-qualified executable token (`\` -> `/`, collapse redundant `.` / `//`),
 * rejecting any `..` traversal segment, drive-relative paths, or trailing slashes.
 * @param {string} token
 * @returns {{ normalized: string, caseInsensitive: boolean } | null}
 */
function normalizeQualifiedExecutablePath(token) {
  const slashed = token.replaceAll('\\', '/');
  if (!slashed || slashed.endsWith('/')) return null;
  const rawSegments = slashed.split('/');
  if (rawSegments.some((seg) => seg === '..')) return null;
  const isUnc = slashed.startsWith('//');
  const isWinDrive = /^[a-zA-Z]:/.test(slashed);
  if (isWinDrive && !/^[a-zA-Z]:\//.test(slashed)) {
    return null;
  }
  const normalized = isUnc
    ? `//${path.posix.normalize(slashed.slice(2)).replace(/^\/+/, '')}`
    : path.posix.normalize(slashed);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.endsWith('/')) return null;
  return {
    normalized,
    caseInsensitive: process.platform === 'win32' || isWinDrive,
  };
}

/**
 * Match `argv[0]` strictly against `prefixExe` without cross-directory basename fallback.
 * - Bare command prefix (no `/`, `\`, `:`): rejects any path-qualified `argv[0]` and requires exact bare-name equality.
 * - Path-qualified prefix: requires normalized full-path equality (no `..` traversal; Windows/drive case-insensitive, POSIX case-sensitive).
 * @param {string} actualExe
 * @param {string} prefixExe
 * @returns {boolean}
 */
function executableMatchesPrefix(actualExe, prefixExe) {
  if (!actualExe || !prefixExe) return false;
  const prefixHasPath = hasExecutablePathQualifier(prefixExe);
  const actualHasPath = hasExecutablePathQualifier(actualExe);
  if (!prefixHasPath) {
    if (actualHasPath) return false;
    if (actualExe === '.' || actualExe === '..' || prefixExe === '.' || prefixExe === '..') return false;
    return actualExe.toLowerCase() === prefixExe.toLowerCase();
  }
  if (!actualHasPath) return false;
  const normPrefix = normalizeQualifiedExecutablePath(prefixExe);
  const normActual = normalizeQualifiedExecutablePath(actualExe);
  if (!normPrefix || !normActual) return false;
  if (normPrefix.caseInsensitive || normActual.caseInsensitive) {
    return normActual.normalized.toLowerCase() === normPrefix.normalized.toLowerCase();
  }
  return normActual.normalized === normPrefix.normalized;
}

/**
 * Enforce `commandPrefixes` token-prefix allowlist against structured `argv[]`.
 * @param {string[]} argv
 * @param {unknown} rawCommandPrefixes
 */
function assertCommandPrefixesAllowed(argv, rawCommandPrefixes) {
  if (rawCommandPrefixes === undefined || rawCommandPrefixes === null) return;
  if (!Array.isArray(rawCommandPrefixes) || rawCommandPrefixes.length === 0) {
    throw createCloudError('COMMAND_PREFIX_DENIED', 'commandPrefixes must be a non-empty array when specified');
  }
  const normalizedPrefixes = rawCommandPrefixes.map(normalizeCommandPrefixTokens);
  const matched = normalizedPrefixes.some((prefixTokens) => {
    if (argv.length < prefixTokens.length) return false;
    if (!executableMatchesPrefix(argv[0], prefixTokens[0])) return false;
    for (let i = 1; i < prefixTokens.length; i += 1) {
      if (argv[i] !== prefixTokens[i]) return false;
    }
    return true;
  });
  if (!matched) {
    throw createCloudError('COMMAND_PREFIX_DENIED', `Command "${argv[0]}" is not permitted by commandPrefixes`);
  }
}

/** @param {unknown[]} values @returns {string} */
function firstString(...values) {
  const f = values.find((v) => typeof v === 'string' && v.trim().length > 0);
  return typeof f === 'string' ? f.trim() : '';
}

/** @param {unknown} value @returns {string | undefined} */
function trimmedOptional(value) {
  return firstString(value) || undefined;
}

const ALL_WORKSPACE_KEYS = Object.freeze([
  'workspacePath',
  'repoPath',
  'targetWorktreePath',
  'worktreePath',
  'cwd',
  'worktreeRoot',
]);
const ALL_TARGET_KEYS = Object.freeze([
  'targetPath',
  'path',
  'filePath',
  'relativePath',
  'subPath',
]);
const FOLDER_ROOT_KEYS = Object.freeze([
  'workspacePath',
  'cwd',
  'path',
  'repoPath',
  'targetWorktreePath',
  'worktreePath',
  'worktreeRoot',
]);
const FOLDER_TARGET_KEYS = Object.freeze([
  'subPath',
  'targetPath',
  'filePath',
  'relativePath',
]);
const WORKTREE_DELETE_REPO_KEYS = Object.freeze(['repoPath']);
const WORKTREE_DELETE_TARGET_KEYS = Object.freeze(['worktreePath', 'workspacePath', 'targetWorktreePath', 'cwd']);
const WORKTREE_ENSURE_REPO_KEYS = Object.freeze(['repoPath', 'workspacePath', 'cwd', 'targetWorktreePath', 'worktreePath']);
const WORKTREE_ENSURE_ROOT_KEYS = Object.freeze(['worktreeRoot']);
const FS_METHODS = new Set(['fs.stat', 'fs.read', 'fs.readImage', 'fs.write', 'fs.delete']);
const FOLDER_LIST_METHODS = new Set(['folder_browse', 'fs.list']);
const WORKTREE_DELETE_METHODS = new Set(['worktree_delete', 'worktree_archive']);

/**
 * Normalize a workspace/directory path string for equivalence comparison.
 * @param {string} rawValue
 * @returns {string}
 */
function normalizeWorkspaceComparable(rawValue) {
  const resolved = path.resolve(rawValue.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Normalize a relative target path string for equivalence comparison.
 * @param {string} rawValue
 * @returns {string}
 */
function normalizeRelativeComparable(rawValue) {
  const replaced = rawValue.trim().replaceAll('\\', '/');
  let normalized = path.posix.normalize(replaced);
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized || '.';
}

/**
 * Resolve a single canonical path value from a group of alias keys.
 * Rejects non-string values, control characters, empty-vs-non-empty fallback confusion,
 * and conflicting alias values that do not normalize to the same path.
 * @param {Record<string, any>} params
 * @param {readonly string[]} keys
 * @param {'workspace' | 'relative'} kind
 * @param {string} label
 * @returns {string | undefined}
 */
function resolveAliasGroup(params, keys, kind, label) {
  /** @type {Array<{ key: string, value: string, comparable: string }>} */
  const nonEmpty = [];
  /** @type {string[]} */
  const emptyKeys = [];

  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const raw = params[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      throw createCloudError('VALIDATION_ERROR', `${key} must be a string`);
    }
    if (/[\0\r\n]/.test(raw)) {
      throw createCloudError('VALIDATION_ERROR', `${key} contains invalid control characters`);
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      emptyKeys.push(key);
      continue;
    }
    const comparable = kind === 'workspace'
      ? normalizeWorkspaceComparable(trimmed)
      : normalizeRelativeComparable(trimmed);
    nonEmpty.push({ key, value: trimmed, comparable });
  }

  if (nonEmpty.length === 0) {
    return undefined;
  }
  if (emptyKeys.length > 0) {
    throw createCloudError(
      'VALIDATION_ERROR',
      `Conflicting ${label} aliases: ${emptyKeys[0]} is empty while ${nonEmpty[0].key} is set`,
    );
  }
  const canonical = nonEmpty[0];
  for (let i = 1; i < nonEmpty.length; i += 1) {
    if (nonEmpty[i].comparable !== canonical.comparable) {
      throw createCloudError(
        'VALIDATION_ERROR',
        `Conflicting ${label} aliases: ${canonical.key} and ${nonEmpty[i].key} disagree`,
      );
    }
  }
  return canonical.value;
}

/**
 * Build a normalized resolved-params record with default empty fields.
 * @param {Partial<{
 *   cwd: string | undefined,
 *   relativePath: string | undefined,
 *   worktreeRoot: string | undefined,
 *   worktreePath: string | undefined,
 *   additionalWorkspaces: string[],
 *   additionalTargets: string[],
 *   packPath: string | undefined,
 *   packOutPath: string | undefined,
 * }>} fields
 */
function buildResolvedParams(fields = {}) {
  return {
    cwd: fields.cwd,
    relativePath: fields.relativePath,
    worktreeRoot: fields.worktreeRoot,
    worktreePath: fields.worktreePath,
    additionalWorkspaces: fields.additionalWorkspaces || [],
    additionalTargets: fields.additionalTargets || [],
    packPath: fields.packPath,
    packOutPath: fields.packOutPath,
  };
}

/**
 * Extract validated `files[]` relative targets for `handoff_probe`.
 * @param {string} method
 * @param {Record<string, any>} safeParams
 * @returns {string[]}
 */
function extractProbeTargetFiles(method, safeParams) {
  if (method !== 'handoff_probe' || !Array.isArray(safeParams.files)) return [];
  /** @type {string[]} */
  const out = [];
  for (const fileEntry of safeParams.files) {
    if (typeof fileEntry !== 'string' || !fileEntry.trim() || /[\0\r\n]/.test(fileEntry)) {
      throw createCloudError('VALIDATION_ERROR', 'handoff_probe files entries must be non-empty strings');
    }
    out.push(fileEntry.trim());
  }
  return out;
}

/**
 * Resolve canonical workspace, target, additional workspace/target, and pack paths
 * for a specific tunnel RPC method. Both trust evaluation and RPC handlers MUST
 * consume the returned object so policy checks and execution never diverge.
 * @param {string} method
 * @param {Record<string, any>} params
 * @returns {ReturnType<typeof buildResolvedParams>}
 */
function resolveMethodParams(method, params) {
  const safeParams = isPlainObject(params) ? params : {};
  if (method === 'drive_status') return buildResolvedParams();

  if (FOLDER_LIST_METHODS.has(method)) {
    return buildResolvedParams({
      cwd: resolveAliasGroup(safeParams, FOLDER_ROOT_KEYS, 'workspace', 'workspace'),
      relativePath: resolveAliasGroup(safeParams, FOLDER_TARGET_KEYS, 'relative', 'target'),
    });
  }

  if (method === 'worktree_ensure') {
    const worktreeRoot = resolveAliasGroup(safeParams, WORKTREE_ENSURE_ROOT_KEYS, 'workspace', 'worktreeRoot');
    return buildResolvedParams({
      cwd: resolveAliasGroup(safeParams, WORKTREE_ENSURE_REPO_KEYS, 'workspace', 'workspace'),
      relativePath: resolveAliasGroup(safeParams, ALL_TARGET_KEYS, 'relative', 'target'),
      worktreeRoot,
      additionalWorkspaces: worktreeRoot ? [worktreeRoot] : [],
    });
  }

  if (WORKTREE_DELETE_METHODS.has(method)) {
    if (safeParams.worktreeRoot !== undefined && safeParams.worktreeRoot !== null) {
      throw createCloudError('VALIDATION_ERROR', `Unexpected worktreeRoot parameter for ${method}`);
    }
    const worktreePath = resolveAliasGroup(safeParams, WORKTREE_DELETE_TARGET_KEYS, 'workspace', 'worktreePath');
    return buildResolvedParams({
      cwd: resolveAliasGroup(safeParams, WORKTREE_DELETE_REPO_KEYS, 'workspace', 'repoPath'),
      relativePath: resolveAliasGroup(safeParams, ALL_TARGET_KEYS, 'relative', 'target'),
      worktreePath,
      additionalWorkspaces: worktreePath ? [worktreePath] : [],
    });
  }

  if (FS_METHODS.has(method) && safeParams.worktreeRoot !== undefined && safeParams.worktreeRoot !== null) {
    throw createCloudError('VALIDATION_ERROR', `Unexpected worktreeRoot parameter for ${method}`);
  }
  const hasPackMethod = PACK_PATH_METHODS.has(method);
  return buildResolvedParams({
    cwd: resolveAliasGroup(safeParams, ALL_WORKSPACE_KEYS, 'workspace', 'workspace'),
    relativePath: resolveAliasGroup(safeParams, ALL_TARGET_KEYS, 'relative', 'target'),
    additionalTargets: extractProbeTargetFiles(method, safeParams),
    packPath: hasPackMethod ? resolveAliasGroup(safeParams, ['packPath'], 'workspace', 'packPath') : undefined,
    packOutPath: hasPackMethod ? resolveAliasGroup(safeParams, ['packOutPath'], 'workspace', 'packOutPath') : undefined,
  });
}

/**
 * Extract normalized workspace/target/command fields for deviceTrust evaluation.
 * @param {Record<string, any>} request
 * @param {Record<string, any>} params
 * @param {string | null} deviceId
 * @param {ReturnType<typeof resolveMethodParams>} [resolvedParams]
 * @returns {Record<string, any>}
 */
function buildTrustEvaluationRequest(request, params, deviceId, resolvedParams) {
  const method = String(request.method || '');
  const resolved = resolvedParams || resolveMethodParams(method, params);
  const argText = Array.isArray(params.args) ? params.args.filter((item) => typeof item === 'string').join(' ') : '';
  const command = typeof params.command === 'string' ? (argText ? `${params.command} ${argText}` : params.command) : undefined;
  return {
    method,
    permissionTier: request.permissionTier,
    spaceId: request.spaceId,
    botId: trimmedOptional(request.botId) || 'space-actor',
    deviceId: deviceId || undefined,
    logicalRepoKey: typeof params.logicalRepoKey === 'string' ? params.logicalRepoKey : undefined,
    cwd: resolved.cwd,
    relativePath: resolved.relativePath,
    additionalWorkspaces: resolved.additionalWorkspaces.length > 0 ? resolved.additionalWorkspaces : undefined,
    additionalTargets: resolved.additionalTargets.length > 0 ? resolved.additionalTargets : undefined,
    packPath: resolved.packPath,
    packOutPath: resolved.packOutPath,
    command,
    ...(trimmedOptional(request.actorUserId) ? { actorUserId: trimmedOptional(request.actorUserId) } : {}),
    ...(method === 'account.remote'
      ? {
        accessKind: params.accessKind === 'grant' ? 'grant' : 'own',
        grantId: trimmedOptional(params.grantId),
        actorDisplayName: trimmedOptional(params.actorDisplayName),
        actorUsername: trimmedOptional(params.actorUsername),
      }
      : {}),
  };
}

/**
 * Resolve an authorized workspace directory and optional inside relative path.
 * @param {any} authority
 * @param {unknown} rawCwd
 * @param {unknown} [rawSubPath]
 * @param {{ forbidGitDir?: boolean }} [options]
 * @returns {{ cwd: string, targetPath: string | null }}
 */
function resolveAuthorizedTarget(authority, rawCwd, rawSubPath, options = {}) {
  const cwd = authority.resolveAuthorizedCwd(rawCwd);
  if (!cwd) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `Workspace is outside workspace-authority: ${String(rawCwd)}`);
  }
  if (rawSubPath === undefined || rawSubPath === null || rawSubPath === '') {
    return { cwd, targetPath: null };
  }
  if (typeof rawSubPath !== 'string' || !rawSubPath.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'targetPath must be a relative path string');
  }
  if (options.forbidGitDir && hasGitDirSegment(rawSubPath)) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'Modification inside .git is forbidden');
  }
  const targetPath = authority.resolveInside(cwd, rawSubPath);
  if (!targetPath) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `Target escapes workspace-authority: ${rawSubPath}`);
  }
  return { cwd, targetPath };
}

/** @param {Record<string, any>} params @returns {Buffer | undefined} */
function decodeOptionalPackBuffer(params) {
  if (Buffer.isBuffer(params.packBuffer)) return params.packBuffer;
  if (typeof params.packBase64 === 'string' && params.packBase64.trim()) {
    return Buffer.from(params.packBase64.trim(), 'base64');
  }
  return undefined;
}

/** @param {Record<string, any> | undefined} request @param {() => string | null} fallbackFn */
function resolveEffectiveDeviceId(request, fallbackFn) {
  return request && typeof request.deviceId === 'string' && request.deviceId.trim() ? request.deviceId.trim() : fallbackFn();
}

/** @param {string} rpcId @param {Record<string, any>} request @param {string | null} deviceId @param {string | null} partitionKey @param {string} method */
function buildRpcAuditBase(rpcId, request, deviceId, partitionKey, method) {
  return { rpcId, spaceId: request.spaceId || null, deviceId: deviceId || null, partitionKey, actorUserId: request.actorUserId || null, method };
}

/** @param {Record<string, any> | undefined} request */
function normalizeOptionalSpaceId(request) {
  return request && typeof request.spaceId === 'string' && request.spaceId.trim() ? request.spaceId.trim() : null;
}

/** @param {Record<string, any> | undefined} request */
function normalizeOptionalPartitionKey(request) {
  return request && typeof request.partitionKey === 'string' && request.partitionKey.trim() ? request.partitionKey.trim() : null;
}

/** @param {{ spaceId: string | null, partitionKey?: string | null }} record @param {Record<string, any> | undefined} request */
function matchesRequestPartition(record, request) {
  if (record.spaceId !== normalizeOptionalSpaceId(request)) return false;
  const reqPart = normalizeOptionalPartitionKey(request);
  if (record.partitionKey || reqPart) {
    return record.partitionKey === reqPart;
  }
  return true;
}

/** @param {Map<string, any>} devLoops @param {unknown} rawLoopId @param {Record<string, any> | undefined} request */
function requireAuthorizedDevLoop(devLoops, rawLoopId, request) {
  const loopId = normalizeNonEmptyId(rawLoopId, 'loopId', 128);
  const record = devLoops.get(loopId);
  if (!record) throw createCloudError('DEV_LOOP_NOT_FOUND', `Unknown dev loop: ${loopId}`);
  if (!matchesRequestPartition(record, request)) {
    throw createCloudError('DEV_LOOP_FORBIDDEN', `Dev loop ${loopId} is not accessible from this space`);
  }
  return record;
}

/**
 * Emit an observe-mode warning audit record when an ungranted `run` action was allowed only
 * because trust validation is set to `observe`.
 * @param {(entry: Record<string, any>) => void} writeAudit
 * @param {Record<string, any>} gate
 * @param {Record<string, any>} auditBase
 * @param {Record<string, any>} [extra]
 */
function writeObserveWarningIfNeeded(writeAudit, gate, auditBase, extra = {}) {
  if (gate?.mode !== 'observe' || gate.auditWarning !== true) return;
  writeAudit({
    event: 'tunnel.rpc.observe_warning',
    ...auditBase,
    ...extra,
    tier: gate.tier,
    mode: 'observe',
    decision: gate.decision,
    wouldDeny: true,
    reason: 'ungranted-run-in-observe',
  });
}

/**
 * Record the trust-validation success audit for an allowed RPC across `enforce`/`observe`/`off`.
 * @param {(entry: Record<string, any>) => void} writeAudit
 * @param {Record<string, any>} gate
 * @param {Record<string, any>} auditBase
 * @param {Record<string, any>} params
 */
function writeAllowedTrustAudit(writeAudit, gate, auditBase, params) {
  if (gate.mode === 'off' || gate.skipAudit === true) return;
  if (gate.mode === 'observe') {
    writeAudit({
      event: 'tunnel.rpc.allowed',
      ...auditBase,
      tier: gate.tier,
      mode: gate.mode,
      decision: gate.decision,
      grantId: gate.grantId || null,
      auditWarning: Boolean(gate.auditWarning),
      wouldDeny: Boolean(gate.wouldDeny),
      params,
    });
    writeObserveWarningIfNeeded(writeAudit, gate, auditBase);
    return;
  }
  writeAudit({ event: 'tunnel.rpc.allowed', ...auditBase, tier: gate.tier, decision: gate.decision, grantId: gate.grantId || null, params });
}

/**
 * Record the `account.remote` success audit, respecting `off` (skip) and `observe` (warn).
 * Actions such as close/renew that succeed without calling `authorize` pass `gate = null`
 * and keep the standard `account.remote` audit entry.
 * @param {(entry: Record<string, any>) => void} writeAudit
 * @param {Record<string, any> | null} gate
 * @param {Record<string, any>} auditBase
 * @param {unknown} action
 */
function writeAccountRemoteTrustAudit(writeAudit, gate, auditBase, action) {
  if (gate && (gate.mode === 'off' || gate.skipAudit === true)) return;
  if (gate && gate.mode === 'observe') {
    writeAudit({
      event: 'account.remote',
      ...auditBase,
      action,
      mode: gate.mode,
      auditWarning: Boolean(gate.auditWarning),
      wouldDeny: Boolean(gate.wouldDeny),
      ...(gate.grantId ? { grantId: gate.grantId } : {}),
    });
    writeObserveWarningIfNeeded(writeAudit, gate, auditBase, { action });
    return;
  }
  writeAudit({ event: 'account.remote', ...auditBase, action });
}

module.exports = {
  ADMISSION_READ_ONLY_METHODS,
  COMMAND_EXEC_METHODS,
  parseSafeCommandSpec,
  parseStructuredArgv,
  validateCommandPrefixesSpec,
  hasCommandExecutionParams,
  assertPathPrefixesAllowed,
  assertCommandPrefixesAllowed,
  resolveMethodParams,
  buildTrustEvaluationRequest,
  resolveAuthorizedTarget,
  decodeOptionalPackBuffer,
  resolveEffectiveDeviceId,
  buildRpcAuditBase,
  normalizeOptionalSpaceId,
  normalizeOptionalPartitionKey,
  matchesRequestPartition,
  requireAuthorizedDevLoop,
  writeAllowedTrustAudit,
  writeAccountRemoteTrustAudit,
};
