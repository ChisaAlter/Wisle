'use strict';

const path = require('node:path');
const { hasGitDirSegment } = require('../workspace-authority');
const { createCloudError, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');

const PACK_PATH_METHODS = new Set(['handoff_release', 'handoff_restore', 'worktree_restore', 'handoff_capture']);
const ADMISSION_READ_ONLY_METHODS = new Set([
  'drive_status', 'folder_browse', 'fs.list', 'fs.stat', 'fs.read',
  'git.status', 'git.diff', 'git.log', 'git.branch_list',
  'worktree_list', 'handoff_probe', 'dev_loop_status', 'ports.list', 'lease.heartbeat',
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
  const exeBase = path.posix.basename(argv[0].replaceAll('\\', '/')).toLowerCase();
  const matched = normalizedPrefixes.some((prefixTokens) => {
    if (argv.length < prefixTokens.length) return false;
    const prefixExe = path.posix.basename(prefixTokens[0].replaceAll('\\', '/')).toLowerCase();
    if (exeBase !== prefixExe && argv[0].toLowerCase() !== prefixTokens[0].toLowerCase()) return false;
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
  const f = values.find((v) => typeof v === 'string');
  return typeof f === 'string' ? f : '';
}

/** @param {unknown} value @returns {string | undefined} */
function trimmedOptional(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Extract normalized workspace/target/command fields for deviceTrust evaluation.
 * @param {Record<string, any>} request
 * @param {Record<string, any>} params
 * @param {string | null} deviceId
 * @returns {Record<string, any>}
 */
function buildTrustEvaluationRequest(request, params, deviceId) {
  const method = String(request.method || '');
  const workspacePath = firstString(params.workspacePath, params.repoPath, params.targetWorktreePath, params.worktreePath, params.cwd);
  const targetPath = firstString(params.targetPath, params.filePath, params.relativePath);
  const argText = Array.isArray(params.args) ? params.args.filter((item) => typeof item === 'string').join(' ') : '';
  const command = typeof params.command === 'string' ? (argText ? `${params.command} ${argText}` : params.command) : undefined;
  const hasPackMethod = PACK_PATH_METHODS.has(method);
  return {
    method,
    permissionTier: request.permissionTier,
    spaceId: request.spaceId,
    botId: trimmedOptional(request.botId) || 'space-actor',
    deviceId: deviceId || undefined,
    logicalRepoKey: typeof params.logicalRepoKey === 'string' ? params.logicalRepoKey : undefined,
    cwd: workspacePath || undefined,
    relativePath: targetPath || undefined,
    path: typeof params.path === 'string' ? params.path : undefined,
    packPath: hasPackMethod ? trimmedOptional(params.packPath) : undefined,
    packOutPath: hasPackMethod ? trimmedOptional(params.packOutPath) : undefined,
    command,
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

module.exports = {
  ADMISSION_READ_ONLY_METHODS,
  COMMAND_EXEC_METHODS,
  parseSafeCommandSpec,
  parseStructuredArgv,
  validateCommandPrefixesSpec,
  hasCommandExecutionParams,
  assertPathPrefixesAllowed,
  assertCommandPrefixesAllowed,
  buildTrustEvaluationRequest,
  resolveAuthorizedTarget,
  decodeOptionalPackBuffer,
  resolveEffectiveDeviceId,
  buildRpcAuditBase,
  normalizeOptionalSpaceId,
  normalizeOptionalPartitionKey,
  matchesRequestPartition,
  requireAuthorizedDevLoop,
};
