'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFile, safeRemove } = require('../../shared/fs-safe');
const { killProcessTree, spawnTreeOptions } = require('../../shared/process-tree');
const { redactAuditSecrets } = require('../desktop-install-control');
const { loadWorkspaceAuthority } = require('../workspace-authority');
const { wrapWorkspaceAuthorityWithExclusions } = require('./cloud-share-exclusions');
const {
  assertNotSensitiveSecretPath,
  createCloudShareDispatchHandlers,
  isCloudShareRpcMethod,
  listDirectoryPaginated,
  readAuthorizedFileRange,
  readAuthorizedImageFile,
} = require('./cloud-share-dispatch');
const { stripControlBridgeSecretsFromEnv } = require('./control-origin-guard');
const { createCloudError, errorCodeOf, errorMessageOf, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');
const { execGitOrThrow, parsePorcelainZ } = require('./handoff-git');
const handoffSnapshotApi = require('./handoff-snapshot');
const { createRemoteLeaseReaper } = require('./remote-lease-reaper');
const {
  ADMISSION_READ_ONLY_METHODS,
  buildRpcAuditBase,
  buildTrustEvaluationRequest,
  decodeOptionalPackBuffer,
  matchesRequestPartition,
  normalizeOptionalPartitionKey,
  normalizeOptionalSpaceId,
  parseSafeCommandSpec,
  requireAuthorizedDevLoop,
  resolveAuthorizedTarget,
  resolveEffectiveDeviceId,
  resolveMethodParams,
  writeAccountRemoteTrustAudit,
  writeAllowedTrustAudit,
} = require('./tunnel-dispatch-helpers');
const { createPortForwardManager } = require('./tunnel-port-forwards');

const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_SUBPROCESS_OUTPUT_BYTES = 512 * 1024;
const MAX_SUBPROCESS_TIMEOUT_MS = 120_000;
const DEFAULT_SUBPROCESS_TIMEOUT_MS = 30_000;
const MAX_DEV_LOOP_LOG_LINES = 200;
const DEFAULT_DEV_LOOP_RETENTION_MS = 60_000;
const DEFAULT_MAX_FINISHED_DEV_LOOPS = 20;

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
 * Create a gated RPC dispatcher for inbound device-tunnel calls.
 * Every invocation passes `deviceTrust.evaluateInboundAction`, `workspace-authority`,
 * and `redactAuditSecrets` before running worktree/handoff/fs/git/dev_loop/ports/subprocess handlers.
 * @param {{
 *   deviceTrust: { evaluateInboundAction: (req: any, opts?: any) => Promise<any> },
 *   accountRemote?: Pick<ReturnType<typeof import('./account-remote').createAccountRemote>, 'dispatch'>,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority> | (() => ReturnType<typeof loadWorkspaceAuthority>),
 *   exclusionsStore?: any,
 *   getCloudShareContext?: Parameters<typeof createCloudShareDispatchHandlers>[0]['getCloudShareContext'],
 *   handoffApi?: typeof handoffSnapshotApi,
 *   getDeviceId?: () => string | null,
 *   confirmAction?: (payload: any) => Promise<boolean | { approved?: boolean }>,
 *   auditLog?: (entry: Record<string, any>) => void,
 *   onTasksChanged?: (tasks: ActiveTunnelTask[]) => void,
 *   spawnImpl?: typeof spawn,
 *   killTreeImpl?: typeof killProcessTree,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   isBlockedTargetPort?: (targetPort: number) => boolean,
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   leaseReaper?: ReturnType<typeof createRemoteLeaseReaper>,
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

  function activeExclusionsStore() {
    return options.exclusionsStore || options.getCloudShareContext?.()?.exclusionsStore || null;
  }

  /** @returns {ReturnType<typeof loadWorkspaceAuthority>} */
  function authority() {
    const base = typeof options.workspaceAuthority === 'function'
      ? options.workspaceAuthority()
      : (options.workspaceAuthority || loadWorkspaceAuthority());
    const store = activeExclusionsStore();
    return store ? wrapWorkspaceAuthorityWithExclusions(base, store) : base;
  }

  const cloudShare = createCloudShareDispatchHandlers({
    getCloudShareContext: options.getCloudShareContext,
    getAuthority: authority,
    resolveAuthorizedTarget,
    now,
  });

  /** @type {Map<string, ActiveTunnelTask>} */
  const activeRpcTasks = new Map();
  /** @type {Map<number, { child: import('child_process').ChildProcess, spaceId: string | null, partitionKey: string | null, startedAtMs: number }>} */
  const activeSubprocesses = new Map();
  /** @type {Map<string, { loopId: string, spaceId: string | null, partitionKey: string | null, cwd: string, command: string, args: string[], pid: number | null, status: string, exitCode: number | null, startedAtMs: number, finishedSeq: number, leaseId: string | null, evictTimer: ReturnType<typeof setTimeout> | null, logs: string[], child: import('child_process').ChildProcess | null }>} */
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

  const leaseReaper = options.leaseReaper || createRemoteLeaseReaper({
    killTreeImpl,
    now,
    onReaped: (event) => writeRedactedAudit({ event: 'tunnel.lease.reaped', ...event }),
  });

  const portForwardManager = createPortForwardManager({
    createServerImpl: options.createServerImpl,
    writeRedactedAudit,
    normalizeSpaceId: normalizeOptionalSpaceId,
    normalizePartitionKey: normalizeOptionalPartitionKey,
    matchesPartition: matchesRequestPartition,
    blockedControlOrigins: options.blockedControlOrigins,
    isBlockedTargetPort: options.isBlockedTargetPort,
    lookupHost: options.lookupHost,
    leaseReaper,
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

  /** @type {Record<string, (params: Record<string, any>, request: Record<string, any>, resolved: ReturnType<typeof resolveMethodParams>) => Promise<any>>} */
  const handlers = {
    drive_status: async () => ({
      roots: authority().authorizedRoots().map((root) => ({ path: root })),
    }),

    folder_browse: async (params, _request, resolved) => listDirectoryPaginated({
      authority: authority(), cwd: resolved.cwd, relativePath: resolved.relativePath,
      params, exclusionsStore: activeExclusionsStore(), resolveAuthorizedTarget,
    }),
    'fs.list': async (params, _request, resolved) => listDirectoryPaginated({
      authority: authority(), cwd: resolved.cwd, relativePath: resolved.relativePath,
      params, exclusionsStore: activeExclusionsStore(), resolveAuthorizedTarget,
    }),

    'fs.stat': async (_params, _request, resolved) => {
      assertNotSensitiveSecretPath(resolved.cwd, 'Workspace');
      assertNotSensitiveSecretPath(resolved.relativePath, 'Target');
      const { targetPath, cwd } = resolveAuthorizedTarget(authority(), resolved.cwd, resolved.relativePath);
      const target = targetPath || cwd;
      assertNotSensitiveSecretPath(target, 'Target');
      const stat = await fs.promises.stat(target);
      return { path: target, size: stat.size, isFile: stat.isFile(), isDirectory: stat.isDirectory(), mtimeMs: stat.mtimeMs };
    },

    'fs.read': async (params, _request, resolved) => {
      assertNotSensitiveSecretPath(resolved.cwd, 'Workspace');
      assertNotSensitiveSecretPath(resolved.relativePath, 'File');
      const { targetPath } = resolveAuthorizedTarget(authority(), resolved.cwd, resolved.relativePath);
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.read requires targetPath');
      return await readAuthorizedFileRange({ targetPath, params });
    },

    'fs.readImage': async (_params, _request, resolved) => {
      assertNotSensitiveSecretPath(resolved.cwd, 'Workspace');
      assertNotSensitiveSecretPath(resolved.relativePath, 'Image');
      const { targetPath } = resolveAuthorizedTarget(authority(), resolved.cwd, resolved.relativePath);
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.readImage requires targetPath');
      return await readAuthorizedImageFile(targetPath);
    },

    'fs.write': async (params, _request, resolved) => {
      assertNotSensitiveSecretPath(resolved.cwd, 'Workspace');
      assertNotSensitiveSecretPath(resolved.relativePath, 'File');
      const { targetPath } = resolveAuthorizedTarget(authority(), resolved.cwd, resolved.relativePath, { forbidGitDir: true });
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.write requires targetPath');
      assertNotSensitiveSecretPath(targetPath, 'File');
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
      if (typeof params.content !== 'string') throw createCloudError('VALIDATION_ERROR', 'fs.write requires string content');
      const buf = Buffer.from(params.content, encoding);
      if (buf.length > MAX_WRITE_BYTES) throw createCloudError('FILE_TOO_LARGE', 'Payload exceeds tunnel write limit');
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await atomicWriteFile(targetPath, buf, { encoding: null });
      return { ok: true, bytesWritten: buf.length };
    },

    'fs.delete': async (_params, _request, resolved) => {
      assertNotSensitiveSecretPath(resolved.cwd, 'Workspace');
      assertNotSensitiveSecretPath(resolved.relativePath, 'File');
      const { targetPath } = resolveAuthorizedTarget(authority(), resolved.cwd, resolved.relativePath, { forbidGitDir: true });
      if (!targetPath) throw createCloudError('VALIDATION_ERROR', 'fs.delete requires targetPath');
      assertNotSensitiveSecretPath(targetPath, 'File');
      await safeRemove(targetPath);
      return { ok: true, removed: true };
    },

    ...cloudShare.handlers,

    'git.status': async (_params, _request, resolved) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(resolved.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const res = await execGitOrThrow(repoCwd, ['status', '--porcelain=v1', '-z'], { binary: true });
      return parsePorcelainZ(res.stdoutBuffer);
    },

    'git.diff': async (params, _request, resolved) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(resolved.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const args = params.staged ? ['diff', '--staged'] : ['diff'];
      const res = await execGitOrThrow(repoCwd, args);
      return { diff: res.stdout };
    },

    'git.log': async (params, _request, resolved) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(resolved.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 20));
      const res = await execGitOrThrow(repoCwd, ['log', `-n`, String(limit), '--oneline']);
      return { entries: res.stdout.split(/\r?\n/).filter(Boolean) };
    },

    'git.branch_list': async (_params, _request, resolved) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(resolved.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const res = await execGitOrThrow(repoCwd, ['branch', '--list']);
      return { branches: res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) };
    },

    worktree_list: async (_params, _request, resolved) => {
      const auth = authority();
      const repoCwd = auth.resolveAuthorizedCwd(resolved.cwd);
      if (!repoCwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'repoPath is outside workspace-authority');
      const res = await execGitOrThrow(repoCwd, ['worktree', 'list', '--porcelain']);
      return { raw: res.stdout };
    },

    worktree_ensure: async (params, _request, resolved) => handoffApi.ensureHandoffWorktree({
      repoPath: resolved.cwd || '',
      worktreeRoot: resolved.worktreeRoot || '',
      worktreeId: String(params.worktreeId || ''),
      baseRef: typeof params.baseRef === 'string' ? params.baseRef : undefined,
      workspaceAuthority: authority(),
    }),

    worktree_restore: async (params, _request, resolved) => handoffApi.restoreToWorktree({
      targetWorktreePath: resolved.cwd || '',
      snapshotCommitSha: typeof params.snapshotCommitSha === 'string' ? params.snapshotCommitSha : undefined,
      refName: typeof params.refName === 'string' ? params.refName : undefined,
      packBuffer: decodeOptionalPackBuffer(params),
      packPath: resolved.packPath,
      expectedBundleSha256: typeof params.expectedBundleSha256 === 'string' ? params.expectedBundleSha256 : undefined,
      expectedFingerprint: params.expectedFingerprint,
      expectedBaseSha: params.expectedBaseSha,
      requireUntouched: params.requireUntouched !== false,
      preserveStaged: params.preserveStaged !== false,
      workspaceAuthority: authority(),
    }),

    worktree_delete: async (params, _request, resolved) => handoffApi.removeHandoffWorktree({
      repoPath: resolved.cwd || '',
      worktreePath: resolved.worktreePath || '',
      force: Boolean(params.force),
      workspaceAuthority: authority(),
    }),

    worktree_archive: async (params, _request, resolved) => handoffApi.removeHandoffWorktree({
      repoPath: resolved.cwd || '',
      worktreePath: resolved.worktreePath || '',
      force: Boolean(params.force),
      workspaceAuthority: authority(),
    }),

    handoff_probe: async (params, _request, resolved) => handoffApi.probeUntouched({
      repoPath: resolved.cwd || '',
      expectedFingerprint: params.expectedFingerprint,
      expectedBaseSha: params.expectedBaseSha,
      files: params.files,
      workspaceAuthority: authority(),
    }),

    handoff_capture: async (params, _request, resolved) => {
      const captured = await handoffApi.captureSnapshot({
        repoPath: resolved.cwd || '',
        snapshotId: typeof params.snapshotId === 'string' && params.snapshotId.length > 0
          ? params.snapshotId
          : `snap_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
        baseSha: typeof params.baseSha === 'string' ? params.baseSha : undefined,
        includeUntracked: params.includeUntracked !== false,
        packOutPath: resolved.packOutPath,
        workspaceAuthority: authority(),
      });
      const includePackBase64 = params.includePackBase64 !== false;
      const { packBuffer, ...meta } = captured;
      return includePackBase64
        ? { ...meta, packBase64: packBuffer.toString('base64') }
        : meta;
    },

    handoff_restore: async (params, _request, resolved) => handoffApi.restoreToWorktree({
      targetWorktreePath: resolved.cwd || '',
      snapshotCommitSha: typeof params.snapshotCommitSha === 'string' ? params.snapshotCommitSha : undefined,
      refName: typeof params.refName === 'string' ? params.refName : undefined,
      packBuffer: decodeOptionalPackBuffer(params),
      packPath: resolved.packPath,
      expectedBundleSha256: typeof params.expectedBundleSha256 === 'string' ? params.expectedBundleSha256 : undefined,
      expectedFingerprint: params.expectedFingerprint,
      expectedBaseSha: params.expectedBaseSha,
      requireUntouched: params.requireUntouched !== false,
      preserveStaged: params.preserveStaged !== false,
      workspaceAuthority: authority(),
    }),

    handoff_release: async (params, _request, resolved) => handoffApi.releaseSnapshot({
      repoPath: resolved.cwd || '',
      snapshotId: String(params.snapshotId || ''),
      packPath: resolved.packPath,
      workspaceAuthority: authority(),
    }),

    'subprocess.exec': async (params, request, resolved) => runAuthorizedSubprocess(params, request, resolved),
    'subprocess.kill': async (params, request) => stopAuthorizedSubprocess(params, request),
    dev_loop_start: async (params, request, resolved) => startDevLoop(params, request, resolved),
    dev_loop_stop: async (params, request) => stopDevLoop(params, request),
    dev_loop_status: async (params, request) => getDevLoopStatus(params, request),
    'ports.list': async (_params, request) => portForwardManager.list(request),
    'ports.forward': async (params, request) => portForwardManager.start(params, request),
    'ports.close': async (params, request) => portForwardManager.close(params, request),
    'lease.heartbeat': async (params) => leaseReaper.heartbeat(
      normalizeNonEmptyId(params.leaseId, 'leaseId', 128),
      params.ttlMs !== undefined ? { ttlMs: Number(params.ttlMs) } : undefined,
    ),
  };

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] @param {ReturnType<typeof resolveMethodParams>} [resolved] */
  async function runAuthorizedSubprocess(params, request, resolved) {
    const cwd = authority().resolveAuthorizedCwd(resolved ? resolved.cwd : undefined);
    if (!cwd) throw createCloudError('WORKSPACE_UNAUTHORIZED', 'subprocess cwd is outside workspace-authority');
    const spec = parseSafeCommandSpec(params.command, params.args);
    const timeoutMs = Number.isFinite(params.timeoutMs)
      ? Math.max(100, Math.min(MAX_SUBPROCESS_TIMEOUT_MS, Number(params.timeoutMs)))
      : DEFAULT_SUBPROCESS_TIMEOUT_MS;

    return await new Promise((resolve, reject) => {
      const child = spawnImpl(spec.command, spec.args, {
        cwd,
        env: stripControlBridgeSecretsFromEnv(process.env),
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
   * @param {ReturnType<typeof resolveMethodParams>} [resolved]
   */
  async function startDevLoop(params, request, resolved) {
    const cwd = authority().resolveAuthorizedCwd(resolved ? resolved.cwd : undefined);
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
      env: stripControlBridgeSecretsFromEnv(process.env),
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
      leaseId: /** @type {string | null} */ (null),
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
      if (record.leaseId) void leaseReaper.release(record.leaseId).catch(() => undefined);
      scheduleDevLoopEviction(record);
      emitTasks();
    });
    child.once('error', (err) => {
      record.status = 'failed';
      record.logs.push(errorMessageOf(err));
      record.child = null;
      if (record.leaseId) void leaseReaper.release(record.leaseId).catch(() => undefined);
      scheduleDevLoopEviction(record);
      emitTasks();
    });
    devLoops.set(loopId, record);
    let leaseSnapshot = null;
    if (Number.isFinite(params.leaseTtlMs) && Number(params.leaseTtlMs) > 0) {
      leaseSnapshot = leaseReaper.registerLease({
        kind: 'dev-loop',
        resourceId: loopId,
        ttlMs: Number(params.leaseTtlMs),
        pid: record.pid,
        onExpire: () => {
          clearDevLoopEvictTimer(record);
          record.status = 'stopped';
          record.child = null;
          if (devLoops.get(loopId) === record) devLoops.delete(loopId);
          emitTasks();
        },
      });
      record.leaseId = leaseSnapshot.leaseId;
    }
    emitTasks();
    return {
      loopId,
      pid: record.pid,
      cwd,
      status: record.status,
      ...(leaseSnapshot ? { leaseId: leaseSnapshot.leaseId, leaseExpiresAtMs: leaseSnapshot.expiresAtMs } : {}),
    };
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function stopDevLoop(params, request) {
    const record = requireAuthorizedDevLoop(devLoops, params.loopId, request);
    clearDevLoopEvictTimer(record);
    if (record.leaseId) {
      await leaseReaper.release(record.leaseId);
      record.leaseId = null;
    }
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
   * @param {string} rpcId
   * @param {Record<string, any>} request
   * @param {Record<string, any>} params
   * @param {string | null} partitionKey
   * @param {Record<string, any>} auditBase
   * @param {(authOpts?: { signal?: AbortSignal }) => Promise<any>} authorize
   */
  async function dispatchAccountRemote(rpcId, request, params, partitionKey, auditBase, authorize) {
    if (!options.accountRemote) {
      const error = createCloudError('RPC_METHOD_NOT_FOUND', 'Account remote unavailable');
      writeRedactedAudit({ event: 'account.remote.error', ...auditBase, action: params.action, code: error.code, message: error.message });
      throw error;
    }
    activeRpcTasks.set(rpcId, {
      kind: 'cloud-rpc', id: rpcId, method: 'account.remote',
      spaceId: normalizeOptionalSpaceId(request), partitionKey, startedAtMs: now(),
    });
    emitTasks();
    /** @type {Record<string, any> | null} */
    let lastGate = null;
    /** @param {{ signal?: AbortSignal }} [authOpts] */
    const trackedAuthorize = async (authOpts = {}) => {
      const gate = await authorize(authOpts);
      lastGate = gate;
      return gate;
    };
    try {
      const result = await options.accountRemote.dispatch(request, trackedAuthorize);
      writeAccountRemoteTrustAudit(writeRedactedAudit, lastGate, auditBase, params.action);
      return result;
    } catch (error) {
      const code = errorCodeOf(error);
      const event = code === 'DEVICE_TRUST_DENIED' ? 'account.remote.denied' : 'account.remote.error';
      writeRedactedAudit({ event, ...auditBase, action: params.action, code, message: errorMessageOf(error) });
      throw error;
    } finally {
      activeRpcTasks.delete(rpcId);
      emitTasks();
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
    const resolvedParams = resolveMethodParams(method, params);
    const isCloudShare = isCloudShareRpcMethod(method);
    if (isCloudShare) {
      cloudShare.assertTripleGate(request);
    }
    const ownerLiveShareContext = isCloudShare ? cloudShare.buildOwnerLiveShareContext(request) : undefined;
    /** @param {{ signal?: AbortSignal }} [authOpts] */
    async function authorize(authOpts = {}) {
      const confirmAction = options.confirmAction
        ? (/** @type {Record<string, any>} */ prompt) => options.confirmAction?.(authOpts.signal ? { ...prompt, signal: authOpts.signal } : prompt)
        : undefined;
      const gate = await options.deviceTrust.evaluateInboundAction(
        buildTrustEvaluationRequest(request, params, effectiveDeviceId, resolvedParams),
        { confirmAction, ...(ownerLiveShareContext ? { ownerLiveShareContext } : {}) },
      );
      if (!gate.allowed) {
        writeRedactedAudit({ event: 'tunnel.rpc.denied', ...auditBase, tier: gate.tier, mode: gate.mode, reason: gate.reason || 'denied' });
        throw createCloudError(gate.code || 'DEVICE_TRUST_DENIED', gate.reason || 'Permission denied');
      }
      assertAdmissionAllowed(method, auditBase);
      return gate;
    }
    if (method === 'account.remote') {
      return await dispatchAccountRemote(rpcId, request, params, partitionKey, auditBase, authorize);
    }
    const gate = await authorize();
    const handler = handlers[method];
    if (!handler) throw createCloudError('RPC_METHOD_NOT_FOUND', `Unsupported tunnel RPC method: ${method}`);
    writeAllowedTrustAudit(writeRedactedAudit, gate, auditBase, params);
    activeRpcTasks.set(rpcId, {
      kind: 'cloud-rpc', id: rpcId, method,
      spaceId: normalizeOptionalSpaceId(request), partitionKey, startedAtMs: now(),
    });
    emitTasks();
    try {
      return await handler(params, request, resolvedParams);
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
    await leaseReaper.dispose();
    await portForwardManager.dispose();
    emitTasks();
  }

  return { dispatch, activeShellWork, setAdmissionPaused, isAdmissionPaused, leaseReaper, dispose };
}

module.exports = { createTunnelDispatcher };
