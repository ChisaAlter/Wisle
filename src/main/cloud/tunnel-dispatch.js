'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFile, safeRemove } = require('../../shared/fs-safe');
const { killProcessTree, spawnTreeOptions } = require('../../shared/process-tree');
const { redactAuditSecrets } = require('../desktop-install-control');
const { hasGitDirSegment, loadWorkspaceAuthority } = require('../workspace-authority');
const { createCloudError, errorCodeOf, errorMessageOf, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');
const { execGitOrThrow, parsePorcelainZ } = require('./handoff-git');
const handoffSnapshotApi = require('./handoff-snapshot');
const { createPortForwardManager } = require('./tunnel-port-forwards');

const MAX_READ_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_SUBPROCESS_OUTPUT_BYTES = 512 * 1024;
const MAX_SUBPROCESS_TIMEOUT_MS = 120_000;
const DEFAULT_SUBPROCESS_TIMEOUT_MS = 30_000;
const MAX_DEV_LOOP_LOG_LINES = 200;
const DEFAULT_DEV_LOOP_RETENTION_MS = 60_000;
const DEFAULT_MAX_FINISHED_DEV_LOOPS = 20;
const SHELL_BINARIES = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'sh', 'sh.exe', 'bash', 'bash.exe', 'zsh', 'zsh.exe', 'dash', 'dash.exe',
  'ash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'busybox', 'env', 'nohup', 'nice', 'timeout', 'stdbuf', 'setsid', 'xargs',
  'wsl', 'wsl.exe', 'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe', 'git-bash.exe',
]);

/**
 * @typedef {object} ActiveTunnelTask
 * @property {'cloud-rpc' | 'cloud-dev-loop'} kind
 * @property {string} id
 * @property {string} method
 * @property {string | null} spaceId
 * @property {string | null} [partitionKey]
 * @property {number} startedAtMs
 * @property {string} [label]
 */

/**
 * Validate executable and argument array for `subprocess.exec` and `dev_loop_start`.
 * Disallows raw shell executables and non-string entries so arguments cannot break out via shell interpolation.
 * @param {unknown} rawCommand
 * @param {unknown} rawArgs
 * @returns {{ command: string, args: string[], commandLine: string }}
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
  const commandLine = [command, ...args].join(' ');
  return { command, args, commandLine };
}

const PACK_PATH_METHODS = new Set(['handoff_release', 'handoff_restore', 'worktree_restore', 'handoff_capture']);
const ADMISSION_READ_ONLY_METHODS = new Set(['drive_status', 'folder_browse', 'fs.list', 'fs.stat', 'fs.read', 'git.status', 'git.diff', 'git.log', 'git.branch_list', 'worktree_list', 'handoff_probe', 'dev_loop_status', 'ports.list']);

/** @param {unknown[]} values @returns {string} */
function firstString(...values) { const f = values.find((v) => typeof v === 'string'); return typeof f === 'string' ? f : ''; }
/** @param {unknown} value @returns {string | undefined} */
function trimmedOptional(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }

/** Extract normalized workspace/target/command fields for deviceTrust evaluation. @param {Record<string, any>} request @param {Record<string, any>} params @param {string | null} deviceId @returns {Record<string, any>} */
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
 * @param {ReturnType<typeof loadWorkspaceAuthority>} authority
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

/**
 * Decode optional base64 handoff packfile from RPC params cleanly.
 * @param {Record<string, any>} params
 * @returns {Buffer | undefined}
 */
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
function normalizeOptionalSpaceId(request) { return request && typeof request.spaceId === 'string' && request.spaceId.trim() ? request.spaceId.trim() : null; }

/** @param {Record<string, any> | undefined} request */
function normalizeOptionalPartitionKey(request) { return request && typeof request.partitionKey === 'string' && request.partitionKey.trim() ? request.partitionKey.trim() : null; }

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
 * Create a gated RPC dispatcher for inbound device-tunnel calls.
 * Every invocation passes `deviceTrust.evaluateInboundAction`, `workspace-authority`,
 * and `redactAuditSecrets` before running worktree/handoff/fs/git/dev_loop/ports/subprocess handlers.
 * @param {{
 *   deviceTrust: { evaluateInboundAction: (req: any, opts?: any) => Promise<any> },
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority> | (() => ReturnType<typeof loadWorkspaceAuthority>),
 *   handoffApi?: typeof handoffSnapshotApi,
 *   getDeviceId?: () => string | null,
 *   confirmAction?: (payload: any) => Promise<boolean | { approved?: boolean }>,
 *   auditLog?: (entry: Record<string, any>) => void,
 *   onTasksChanged?: (tasks: ActiveTunnelTask[]) => void,
 *   spawnImpl?: typeof spawn,
 *   killTreeImpl?: typeof killProcessTree,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   isBlockedTargetPort?: (targetPort: number) => boolean,
 *   createServerImpl?: typeof import('node:net').createServer,
 *   devLoopRetentionMs?: number,
 *   maxFinishedDevLoops?: number,
 *   now?: () => number,
 * }} options
 */
function createTunnelDispatcher(options) {
  if (!options || !options.deviceTrust || typeof options.deviceTrust.evaluateInboundAction !== 'function') {
    throw createCloudError('VALIDATION_ERROR', 'createTunnelDispatcher requires deviceTrust');
  }
  const handoffApi = options.handoffApi || handoffSnapshotApi;
  const auditLog = typeof options.auditLog === 'function' ? options.auditLog : () => {};
  const onTasksChanged = typeof options.onTasksChanged === 'function' ? options.onTasksChanged : () => {};
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const killTreeImpl = typeof options.killTreeImpl === 'function' ? options.killTreeImpl : killProcessTree;
  const devLoopRetentionMs = typeof options.devLoopRetentionMs === 'number' && Number.isFinite(options.devLoopRetentionMs)
    ? Math.max(0, options.devLoopRetentionMs)
    : DEFAULT_DEV_LOOP_RETENTION_MS;
  const maxFinishedDevLoops = typeof options.maxFinishedDevLoops === 'number' && Number.isFinite(options.maxFinishedDevLoops)
    ? Math.max(0, Math.floor(options.maxFinishedDevLoops))
    : DEFAULT_MAX_FINISHED_DEV_LOOPS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const getDeviceId = typeof options.getDeviceId === 'function' ? options.getDeviceId : () => null;

  /** @returns {ReturnType<typeof loadWorkspaceAuthority>} */
  function authority() {
    if (typeof options.workspaceAuthority === 'function') {
      return options.workspaceAuthority();
    }
    return options.workspaceAuthority || loadWorkspaceAuthority();
  }

  /** @type {Map<string, ActiveTunnelTask>} */
  const activeRpcTasks = new Map();
  /** @type {Map<number, { child: import('child_process').ChildProcess, spaceId: string | null, partitionKey: string | null, startedAtMs: number }>} */
  const activeSubprocesses = new Map();
  /** @type {Map<string, { loopId: string, spaceId: string | null, partitionKey: string | null, cwd: string, command: string, args: string[], pid: number | null, status: string, exitCode: number | null, startedAtMs: number, finishedSeq: number, evictTimer: ReturnType<typeof setTimeout> | null, logs: string[], child: import('child_process').ChildProcess | null }>} */
  const devLoops = new Map();
  let finishedLoopSeq = 0;
  let admissionPaused = false;

  /** @param {boolean} locked */
  function setAdmissionPaused(locked) { admissionPaused = Boolean(locked); }
  function isAdmissionPaused() { return admissionPaused; }

  /** @param {Record<string, any>} entry */
  function writeRedactedAudit(entry) {
    const redacted = /** @type {Record<string, any>} */ (redactAuditSecrets({ ts: new Date(now()).toISOString(), ...entry }));
    auditLog(redacted);
  }

  const portForwardManager = createPortForwardManager({
    createServerImpl: options.createServerImpl,
    writeRedactedAudit,
    normalizeSpaceId: normalizeOptionalSpaceId,
    normalizePartitionKey: normalizeOptionalPartitionKey,
    matchesPartition: matchesRequestPartition,
    blockedControlOrigins: options.blockedControlOrigins,
    isBlockedTargetPort: options.isBlockedTargetPort,
  });

  /** @returns {ActiveTunnelTask[]} */
  function activeShellWork() {
    /** @type {ActiveTunnelTask[]} */
    const out = Array.from(activeRpcTasks.values()).map((item) => ({ ...item }));
    for (const loop of devLoops.values()) {
      if (loop.status !== 'running') continue;
      out.push({
        kind: 'cloud-dev-loop',
        id: loop.loopId,
        method: 'dev_loop_start',
        spaceId: loop.spaceId,
        partitionKey: loop.partitionKey,
        startedAtMs: loop.startedAtMs,
        label: loop.command,
      });
    }
    return out;
  }

  function emitTasks() {
    onTasksChanged(activeShellWork());
  }

  /** @type {Record<string, (params: Record<string, any>, request: Record<string, any>) => Promise<any>>} */
  const handlers = {
    drive_status: async () => ({
      roots: authority().authorizedRoots().map((root) => ({ path: root })),
    }),

    folder_browse: async (params) => listDirectoryEntries(authority(), params),
    'fs.list': async (params) => listDirectoryEntries(authority(), params),

    'fs.stat': async (params) => {
      const { targetPath, cwd } = resolveAuthorizedTarget(authority(), params.workspacePath || params.cwd, params.targetPath || params.path);
      const target = targetPath || cwd;
      const stat = await fs.promises.stat(target);
      return {
        path: target,
        size: stat.size,
        isFile: stat.isFile(),
        isDirectory: stat.isDirectory(),
        mtimeMs: stat.mtimeMs,
      };
    },

    'fs.read': async (params) => {
      const { targetPath } = resolveAuthorizedTarget(authority(), params.workspacePath || params.cwd, params.targetPath || params.path);
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.read requires targetPath');
      const stat = await fs.promises.stat(targetPath);
      if (!stat.isFile()) throw createCloudError('VALIDATION_ERROR', 'Target is not a regular file');
      if (stat.size > MAX_READ_BYTES) throw createCloudError('FILE_TOO_LARGE', 'File exceeds tunnel read limit');
      const buf = await fs.promises.readFile(targetPath);
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
      return { content: buf.toString(encoding), encoding, size: buf.length };
    },

    'fs.write': async (params) => {
      const { targetPath } = resolveAuthorizedTarget(
        authority(),
        params.workspacePath || params.cwd,
        params.targetPath || params.path,
        { forbidGitDir: true },
      );
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.write requires targetPath');
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
      if (typeof params.content !== 'string') throw createCloudError('VALIDATION_ERROR', 'fs.write requires string content');
      const buf = Buffer.from(params.content, encoding);
      if (buf.length > MAX_WRITE_BYTES) throw createCloudError('FILE_TOO_LARGE', 'Payload exceeds tunnel write limit');
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await atomicWriteFile(targetPath, buf, { encoding: null });
      return { ok: true, bytesWritten: buf.length };
    },

    'fs.delete': async (params) => {
      const { targetPath } = resolveAuthorizedTarget(
        authority(),
        params.workspacePath || params.cwd,
        params.targetPath || params.path,
        { forbidGitDir: true },
      );
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.delete requires targetPath');
      await safeRemove(targetPath);
      return { ok: true, removed: true };
    },

    'git.status': async (params) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(params.workspacePath || params.repoPath || params.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const res = await execGitOrThrow(repoCwd, ['status', '--porcelain=v1', '-z'], { binary: true });
      return parsePorcelainZ(res.stdoutBuffer);
    },

    'git.diff': async (params) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(params.workspacePath || params.repoPath || params.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const args = params.staged ? ['diff', '--staged'] : ['diff'];
      const res = await execGitOrThrow(repoCwd, args);
      return { diff: res.stdout };
    },

    'git.log': async (params) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(params.workspacePath || params.repoPath || params.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 20));
      const res = await execGitOrThrow(repoCwd, ['log', `-n`, String(limit), '--oneline']);
      return { entries: res.stdout.split(/\r?\n/).filter(Boolean) };
    },

    'git.branch_list': async (params) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(params.workspacePath || params.repoPath || params.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const res = await execGitOrThrow(repoCwd, ['branch', '--list']);
      return { branches: res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) };
    },

    worktree_list: async (params) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(params.repoPath || params.workspacePath);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const res = await execGitOrThrow(repoCwd, ['worktree', 'list', '--porcelain']);
      return { raw: res.stdout };
    },

    worktree_ensure: async (params) => handoffApi.ensureHandoffWorktree({
      repoPath: String(params.repoPath || params.workspacePath || ''),
      worktreeRoot: String(params.worktreeRoot || ''),
      worktreeId: String(params.worktreeId || ''),
      baseRef: typeof params.baseRef === 'string' ? params.baseRef : undefined,
      workspaceAuthority: authority(),
    }),

    worktree_restore: async (params) => handoffApi.restoreToWorktree({
      targetWorktreePath: String(params.targetWorktreePath || params.worktreePath || params.workspacePath || ''),
      snapshotCommitSha: typeof params.snapshotCommitSha === 'string' ? params.snapshotCommitSha : undefined,
      refName: typeof params.refName === 'string' ? params.refName : undefined,
      packBuffer: decodeOptionalPackBuffer(params),
      packPath: typeof params.packPath === 'string' ? params.packPath : undefined,
      expectedBundleSha256: typeof params.expectedBundleSha256 === 'string' ? params.expectedBundleSha256 : undefined,
      expectedFingerprint: params.expectedFingerprint,
      expectedBaseSha: params.expectedBaseSha,
      requireUntouched: params.requireUntouched !== false,
      preserveStaged: params.preserveStaged !== false,
      workspaceAuthority: authority(),
    }),

    worktree_delete: async (params) => handoffApi.removeHandoffWorktree({
      repoPath: String(params.repoPath || ''),
      worktreePath: String(params.worktreePath || params.workspacePath || ''),
      force: Boolean(params.force),
      workspaceAuthority: authority(),
    }),

    worktree_archive: async (params) => handoffApi.removeHandoffWorktree({
      repoPath: String(params.repoPath || ''),
      worktreePath: String(params.worktreePath || params.workspacePath || ''),
      force: Boolean(params.force),
      workspaceAuthority: authority(),
    }),

    handoff_probe: async (params) => handoffApi.probeUntouched({
      repoPath: String(params.repoPath || params.workspacePath || ''),
      expectedFingerprint: params.expectedFingerprint,
      expectedBaseSha: params.expectedBaseSha,
      files: params.files,
      workspaceAuthority: authority(),
    }),

    handoff_capture: async (params) => {
      const captured = await handoffApi.captureSnapshot({
        repoPath: String(params.repoPath || params.workspacePath || ''),
        snapshotId: typeof params.snapshotId === 'string' && params.snapshotId.length > 0
          ? params.snapshotId
          : `snap_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
        baseSha: typeof params.baseSha === 'string' ? params.baseSha : undefined,
        includeUntracked: params.includeUntracked !== false,
        packOutPath: typeof params.packOutPath === 'string' ? params.packOutPath : undefined,
        workspaceAuthority: authority(),
      });
      const includePackBase64 = params.includePackBase64 !== false;
      const { packBuffer, ...meta } = captured;
      return includePackBase64
        ? { ...meta, packBase64: packBuffer.toString('base64') }
        : meta;
    },

    handoff_restore: async (params) => handoffApi.restoreToWorktree({
      targetWorktreePath: String(params.targetWorktreePath || params.worktreePath || params.workspacePath || ''),
      snapshotCommitSha: typeof params.snapshotCommitSha === 'string' ? params.snapshotCommitSha : undefined,
      refName: typeof params.refName === 'string' ? params.refName : undefined,
      packBuffer: decodeOptionalPackBuffer(params),
      packPath: typeof params.packPath === 'string' ? params.packPath : undefined,
      expectedBundleSha256: typeof params.expectedBundleSha256 === 'string' ? params.expectedBundleSha256 : undefined,
      expectedFingerprint: params.expectedFingerprint,
      expectedBaseSha: params.expectedBaseSha,
      requireUntouched: params.requireUntouched !== false,
      preserveStaged: params.preserveStaged !== false,
      workspaceAuthority: authority(),
    }),

    handoff_release: async (params) => handoffApi.releaseSnapshot({
      repoPath: String(params.repoPath || params.workspacePath || ''),
      snapshotId: String(params.snapshotId || ''),
      packPath: typeof params.packPath === 'string' ? params.packPath : undefined,
      workspaceAuthority: authority(),
    }),

    'subprocess.exec': async (params, request) => runAuthorizedSubprocess(params, request),
    'subprocess.kill': async (params, request) => stopAuthorizedSubprocess(params, request),
    dev_loop_start: async (params, request) => startDevLoop(params, request),
    dev_loop_stop: async (params, request) => stopDevLoop(params, request),
    dev_loop_status: async (params, request) => getDevLoopStatus(params, request),
    'ports.list': async (_params, request) => portForwardManager.list(request),
    'ports.forward': async (params, request) => portForwardManager.start(params, request),
    'ports.close': async (params, request) => portForwardManager.close(params, request),
  };

  /**
   * @param {ReturnType<typeof loadWorkspaceAuthority>} auth
   * @param {Record<string, any>} params
   */
  async function listDirectoryEntries(auth, params) {
    const rawRoot = params.workspacePath || params.cwd || params.path;
    if (!rawRoot) {
      return {
        cwd: null,
        entries: auth.authorizedRoots().map((root) => ({ name: root, path: root, kind: 'directory' })),
      };
    }
    const { cwd, targetPath } = resolveAuthorizedTarget(auth, rawRoot, params.subPath || params.targetPath);
    const dir = targetPath || cwd;
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    const entries = dirents
      .filter((d) => d.name !== '.git' && !d.isSymbolicLink())
      .slice(0, 500)
      .map((d) => ({ name: d.name, kind: d.isDirectory() ? 'directory' : 'file' }));
    return { cwd: dir, entries };
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function runAuthorizedSubprocess(params, request) {
    const cwd = authority().resolveAuthorizedCwd(params.workspacePath || params.cwd);
    if (!cwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'subprocess cwd is outside workspace-authority');
    const spec = parseSafeCommandSpec(params.command, params.args);
    const timeoutMs = Number.isFinite(params.timeoutMs)
      ? Math.max(100, Math.min(MAX_SUBPROCESS_TIMEOUT_MS, Number(params.timeoutMs)))
      : DEFAULT_SUBPROCESS_TIMEOUT_MS;

    return await new Promise((resolve, reject) => {
      const child = spawnImpl(spec.command, spec.args, {
        cwd,
        shell: false,
        windowsHide: true,
        ...spawnTreeOptions(),
      });
      const pid = typeof child.pid === 'number' ? child.pid : null;
      if (pid !== null) {
        activeSubprocesses.set(pid, {
          child, spaceId: normalizeOptionalSpaceId(request), partitionKey: normalizeOptionalPartitionKey(request), startedAtMs: now(),
        });
      }
      /** @type {Buffer[]} */
      const stdoutChunks = [];
      /** @type {Buffer[]} */
      const stderrChunks = [];
      let totalBytes = 0;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        if (pid !== null) void killTreeImpl(pid, { graceMs: 500 });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      /** @param {Buffer[]} list @param {Buffer} chunk */
      const collect = (list, chunk) => {
        if (totalBytes >= MAX_SUBPROCESS_OUTPUT_BYTES) return;
        const remaining = MAX_SUBPROCESS_OUTPUT_BYTES - totalBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        totalBytes += slice.length;
        list.push(slice);
      };
      if (child.stdout) child.stdout.on('data', (chunk) => collect(stdoutChunks, Buffer.from(chunk)));
      if (child.stderr) child.stderr.on('data', (chunk) => collect(stderrChunks, Buffer.from(chunk)));

      child.once('error', (error) => {
        clearTimeout(timer);
        if (pid !== null) activeSubprocesses.delete(pid);
        reject(createCloudError('SUBPROCESS_FAILED', errorMessageOf(error)));
      });

      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (pid !== null) activeSubprocesses.delete(pid);
        resolve({
          pid,
          exitCode: code,
          signal,
          timedOut,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });
    });
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function stopAuthorizedSubprocess(params, request) {
    const pid = Number(params.pid);
    const entry = Number.isInteger(pid) && pid > 0 ? activeSubprocesses.get(pid) : undefined;
    if (!entry) {
      throw createCloudError('SUBPROCESS_NOT_FOUND', `No active tunnel subprocess with pid ${String(params.pid)}`);
    }
    if (!matchesRequestPartition(entry, request)) {
      throw createCloudError('SUBPROCESS_FORBIDDEN', `Subprocess ${pid} is not accessible from this space`);
    }
    const stopped = await killTreeImpl(pid, { graceMs: 1000 });
    activeSubprocesses.delete(pid);
    return { ok: true, pid, stopped };
  }

  /** @param {{ evictTimer: ReturnType<typeof setTimeout> | null }} record */
  function clearDevLoopEvictTimer(record) {
    if (!record.evictTimer) return;
    clearTimeout(record.evictTimer);
    record.evictTimer = null;
  }

  /** @param {{ loopId: string, status: string, finishedSeq: number, evictTimer: ReturnType<typeof setTimeout> | null }} record */
  function scheduleDevLoopEviction(record) {
    if (devLoops.get(record.loopId) !== record) return;
    clearDevLoopEvictTimer(record);
    finishedLoopSeq += 1;
    record.finishedSeq = finishedLoopSeq;
    if (devLoopRetentionMs <= 0 || maxFinishedDevLoops <= 0) {
      devLoops.delete(record.loopId);
      return;
    }
    record.evictTimer = setTimeout(() => {
      record.evictTimer = null;
      if (devLoops.get(record.loopId) === record) devLoops.delete(record.loopId);
    }, devLoopRetentionMs);
    if (typeof record.evictTimer.unref === 'function') record.evictTimer.unref();
    const finished = Array.from(devLoops.values()).filter((rec) => rec.status !== 'running');
    if (finished.length <= maxFinishedDevLoops) return;
    finished.sort((a, b) => a.finishedSeq - b.finishedSeq);
    for (const victim of finished.slice(0, finished.length - maxFinishedDevLoops)) {
      clearDevLoopEvictTimer(victim);
      if (devLoops.get(victim.loopId) === victim) devLoops.delete(victim.loopId);
    }
  }

  /**
   * @param {Record<string, any>} params
   * @param {Record<string, any>} request
   */
  async function startDevLoop(params, request) {
    const cwd = authority().resolveAuthorizedCwd(params.workspacePath || params.cwd);
    if (!cwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'dev_loop cwd is outside workspace-authority');
    const spec = parseSafeCommandSpec(params.command, params.args);
    const loopId = typeof params.loopId === 'string' && params.loopId.trim()
      ? normalizeNonEmptyId(params.loopId, 'loopId', 128)
      : `loop_${crypto.randomUUID().slice(0, 12)}`;
    const reqSpaceId = normalizeOptionalSpaceId(request);
    const reqPartitionKey = normalizeOptionalPartitionKey(request);
    const existing = devLoops.get(loopId);
    if (existing && !matchesRequestPartition(existing, request)) {
      throw createCloudError('DEV_LOOP_FORBIDDEN', `Dev loop ${loopId} is not accessible from this space`);
    }
    if (existing && existing.status === 'running') {
      throw createCloudError('DEV_LOOP_CONFLICT', `Dev loop ${loopId} is already running`);
    }
    if (existing) clearDevLoopEvictTimer(existing);

    const child = spawnImpl(spec.command, spec.args, {
      cwd,
      shell: false,
      windowsHide: true,
      ...spawnTreeOptions(),
    });
    const record = {
      loopId,
      spaceId: reqSpaceId,
      partitionKey: reqPartitionKey,
      cwd,
      command: spec.command,
      args: spec.args,
      pid: typeof child.pid === 'number' ? child.pid : null,
      status: 'running',
      exitCode: /** @type {number | null} */ (null),
      startedAtMs: now(),
      finishedSeq: 0,
      evictTimer: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
      logs: /** @type {string[]} */ ([]),
      child: /** @type {import('child_process').ChildProcess | null} */ (child),
    };
    const appendLog = (/** @type {Buffer} */ chunk) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (!line) continue;
        record.logs.push(line);
        if (record.logs.length > MAX_DEV_LOOP_LOG_LINES) record.logs.shift();
      }
    };
    if (child.stdout) child.stdout.on('data', appendLog);
    if (child.stderr) child.stderr.on('data', appendLog);
    child.once('close', (code) => {
      record.status = 'stopped';
      record.exitCode = code;
      record.child = null;
      scheduleDevLoopEviction(record);
      emitTasks();
    });
    child.once('error', (err) => {
      record.status = 'failed';
      record.logs.push(errorMessageOf(err));
      record.child = null;
      scheduleDevLoopEviction(record);
      emitTasks();
    });
    devLoops.set(loopId, record);
    emitTasks();
    return { loopId, pid: record.pid, cwd, status: record.status };
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function stopDevLoop(params, request) {
    const record = requireAuthorizedDevLoop(devLoops, params.loopId, request);
    clearDevLoopEvictTimer(record);
    if (record.pid && record.status === 'running') {
      await killTreeImpl(record.pid, { graceMs: 1000 });
    }
    record.status = 'stopped';
    record.child = null;
    if (devLoops.get(record.loopId) === record) {
      devLoops.delete(record.loopId);
    }
    emitTasks();
    return { loopId: record.loopId, stopped: true };
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function getDevLoopStatus(params, request) {
    if (typeof params.loopId === 'string' && params.loopId.trim()) {
      const record = requireAuthorizedDevLoop(devLoops, params.loopId, request);
      return {
        loopId: record.loopId, status: record.status, pid: record.pid,
        cwd: record.cwd, exitCode: record.exitCode, logs: record.logs.slice(-50),
      };
    }
    return {
      loops: Array.from(devLoops.values())
        .filter((r) => matchesRequestPartition(r, request))
        .map((r) => ({ loopId: r.loopId, status: r.status, pid: r.pid, cwd: r.cwd, exitCode: r.exitCode })),
    };
  }

  /** @param {string} method @param {Record<string, any>} auditBase */
  function assertAdmissionAllowed(method, auditBase) {
    if (admissionPaused && !ADMISSION_READ_ONLY_METHODS.has(method)) {
      writeRedactedAudit({ event: 'tunnel.rpc.paused', ...auditBase, code: 'dshd/admission-locked', retryable: true });
      throw createCloudError('dshd/admission-locked', 'Desktop maintenance lock is active; retry after unlock', { retryable: true });
    }
  }

  /**
   * Evaluate trust, enforce workspace-authority, log redacted audit, and execute RPC.
   * @param {Record<string, any>} request
   * @returns {Promise<any>}
   */
  async function dispatch(request) {
    if (!isPlainObject(request)) {
      throw createCloudError('VALIDATION_ERROR', 'rpc.request payload must be an object');
    }
    const rpcId = normalizeNonEmptyId(request.rpcId || crypto.randomUUID(), 'rpcId', 128);
    const method = normalizeNonEmptyId(request.method, 'method', 128);
    const params = isPlainObject(request.params) ? request.params : {};
    const effectiveDeviceId = resolveEffectiveDeviceId(request, getDeviceId);
    const partitionKey = normalizeOptionalPartitionKey(request);
    const auditBase = buildRpcAuditBase(rpcId, request, effectiveDeviceId, partitionKey, method);
    assertAdmissionAllowed(method, auditBase);
    const gate = await options.deviceTrust.evaluateInboundAction(
      buildTrustEvaluationRequest(request, params, effectiveDeviceId),
      { confirmAction: options.confirmAction },
    );
    if (!gate.allowed) {
      writeRedactedAudit({ event: 'tunnel.rpc.denied', ...auditBase, tier: gate.tier, mode: gate.mode, reason: gate.reason || 'denied' });
      throw createCloudError(gate.code || 'DEVICE_TRUST_DENIED', gate.reason || 'Permission denied');
    }
    assertAdmissionAllowed(method, auditBase);
    const handler = handlers[method];
    if (!handler) throw createCloudError('RPC_METHOD_NOT_FOUND', `Unsupported tunnel RPC method: ${method}`);
    writeRedactedAudit({ event: 'tunnel.rpc.allowed', ...auditBase, tier: gate.tier, decision: gate.decision, grantId: gate.grantId || null, params });
    activeRpcTasks.set(rpcId, {
      kind: 'cloud-rpc', id: rpcId, method,
      spaceId: normalizeOptionalSpaceId(request), partitionKey, startedAtMs: now(),
    });
    emitTasks();
    try {
      return await handler(params, request);
    } catch (error) {
      writeRedactedAudit({ event: 'tunnel.rpc.error', ...auditBase, code: errorCodeOf(error), message: errorMessageOf(error) });
      throw error;
    } finally {
      activeRpcTasks.delete(rpcId);
      emitTasks();
    }
  }

  /** Stop all running tunnel dev loops, active subprocesses, and port forwards. */
  async function dispose() {
    for (const [pid] of activeSubprocesses.entries()) {
      await killTreeImpl(pid, { graceMs: 300 }).catch(() => false);
      activeSubprocesses.delete(pid);
    }
    const loopsToStop = Array.from(devLoops.values());
    devLoops.clear();
    for (const loop of loopsToStop) {
      clearDevLoopEvictTimer(loop);
      if (loop.pid && loop.status === 'running') {
        await killTreeImpl(loop.pid, { graceMs: 300 }).catch(() => false);
      }
      loop.status = 'stopped';
      loop.child = null;
    }
    await portForwardManager.dispose();
    emitTasks();
  }

  return { dispatch, activeShellWork, setAdmissionPaused, isAdmissionPaused, dispose };
}

module.exports = { createTunnelDispatcher };
