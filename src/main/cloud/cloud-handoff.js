'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { decodeRemoteHandoffPayload, parseSafeBuildCommand, runLocalBuildCommand } = require('./cloud-api');
const { createCloudError, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');
const { execGitOrThrow } = require('./handoff-git');
const handoffSnapshot = require('./handoff-snapshot');

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_DEFAULT_ALLOWLIST = Object.freeze([
  'fs.list',
  'fs.read',
  'fs.stat',
  'fs.write',
  'git.status',
  'git.diff',
  'git.log',
  'git.branch_list',
  'worktree_list',
  'worktree_ensure',
  'worktree_restore',
  'handoff_probe',
  'handoff_capture',
  'handoff_restore',
  'dev_loop_stop',
  'dev_loop_status',
  'ports.list',
  'ports.forward',
  'ports.close',
]);

/**
 * Resolve path-prefix grant list from optional `workspacePath` validated against `workspaceAuthority`.
 * @param {any} authority
 * @param {Record<string, any>} payload
 * @param {'read-only' | 'run'} allowedTier
 * @returns {{ workspacePath: string, pathPrefixes: string[] }}
 */
function resolveStandingGrantScope(authority, payload, allowedTier) {
  const candidate = typeof payload.workspacePath === 'string' ? payload.workspacePath.trim() : '';
  const workspacePath = candidate ? authority.resolveAuthorizedCwd(candidate) : '';
  if (candidate && !workspacePath) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'standing-grant workspacePath is outside workspace-authority');
  }
  const wholeWorkspace = workspacePath || (allowedTier === 'run' && !payload.logicalRepoKey && !Array.isArray(payload.commandPrefixes));
  const pathPrefixes = Array.isArray(payload.pathPrefixes) && payload.pathPrefixes.length > 0
    ? payload.pathPrefixes : (wholeWorkspace ? ['.'] : []);
  return { workspacePath, pathPrefixes };
}

/** @param {unknown} mode */
function formatTrustModeLabel(mode) {
  if (mode === 'enforce') return '严格保护';
  if (mode === 'observe') return '仅记录';
  if (mode === 'off') return '关闭校验';
  return String(mode || '未知模式');
}

/** @param {unknown} tier */
function formatTierLabel(tier) {
  if (tier === 'read-only') return '仅读取';
  if (tier === 'run') return '读写与运行';
  return String(tier || '本地操作');
}

/** @param {unknown} reason */
function formatTrustReasonLabel(reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text || text === 'seal-tamper') return '本机安全策略校验未通过';
  if (text === 'keychain-unavailable') return '系统密钥链当前不可用';
  if (text === 'macos-rebrand-key-mismatch') return '应用签名已变更，系统钥匙串密钥不匹配';
  if (text.startsWith('trust-tampered')) return '检测到本地安全策略文件被修改';
  return text;
}

/** @param {unknown} method */
function formatActionMethodLabel(method) {
  const text = typeof method === 'string' ? method.trim() : '';
  if (text === 'fs.read' || text === 'fs.list' || text === 'fs.stat') return '读取工作区文件';
  if (text === 'fs.write') return '写入工作区文件';
  if (text === 'subprocess.exec') return '执行本地命令';
  if (text.startsWith('git.')) return '执行 Git 操作';
  if (text.startsWith('ports.')) return '管理本地端口转发';
  if (text.startsWith('handoff_')) return '同步仓库快照';
  if (text.startsWith('worktree_')) return '管理隔离工作副本';
  if (text.startsWith('dev_loop_')) return '管理本地运行任务';
  return text ? `执行操作（${text}）` : '执行本地操作';
}

/** @type {Record<string, (prompt: Record<string, any>) => Record<string, any>>} */
const NATIVE_PROMPT_BUILDERS = {
  'trust-mode-downgrade': (prompt) => ({
    title: '确认降低本机执行安全等级',
    message: `将本机安全校验策略从「${formatTrustModeLabel(prompt.fromMode)}」降级为「${formatTrustModeLabel(prompt.toMode)}」`,
    detail: prompt.reason
      ? `降级后远程智能体可执行更多本机操作。原因：${formatTrustReasonLabel(prompt.reason)}`
      : '降级后远程智能体可执行更多本机操作，请确认你信任当前操作来源。',
    confirmLabel: '确认降级',
  }),
  'standing-grant': (prompt) => {
    const grant = prompt.grant || {};
    const tools = Array.isArray(grant.toolAllowlist) ? grant.toolAllowlist.join('、') : '';
    const target = grant.workspacePath || grant.logicalRepoKey || grant.pathPrefixes?.join(', ') || '已授权的工作区';
    const days = grant.expiresAtMs && grant.createdAtMs
      ? Math.max(1, Math.round((grant.expiresAtMs - grant.createdAtMs) / DAY_MS))
      : 7;
    return {
      title: '确认授予免确认目录权限（不超过 30 天）',
      message: `允许工作空间 ${grant.spaceId || ''} 在 ${days} 天内自动执行「${formatTierLabel(grant.allowedTier)}」操作`,
      detail: `设备：${grant.deviceId || '不限设备'}\n工作区：${target}\n有效期至：${new Date(grant.expiresAtMs).toLocaleString()}\n授权范围：${tools || '已限定安全操作范围'}`,
      confirmLabel: '确认授权',
    };
  },
  'trust-reset': (prompt) => {
    if (prompt.reason === 'macos-rebrand-key-mismatch') {
      return {
        title: '确认重置本机安全策略（macOS 钥匙串密钥不匹配）',
        message: '更新到 Wisle 后 macOS 钥匙串条目已变更，无法使用旧密钥验证本机安全策略',
        detail: '由于未能读取旧版钥匙串，本机安全策略已锁定为「严格保护」。确认重置将使用当前 Wisle 钥匙串重建受信任基线并保持严格保护模式（原有受信任工作区与免确认授权需重新添加），无需手动删除文件。',
        confirmLabel: '确认重置',
      };
    }
    return {
      title: '确认重置被锁定的本机安全策略',
      message: '检测到本机安全策略异常，重置将重建受信任基线并保持严格保护模式',
      detail: `原因：${formatTrustReasonLabel(prompt.reason)}`,
      confirmLabel: '确认重置',
    };
  },
  'inbound-action': (prompt) => {
    const req = prompt.request || {};
    if (req.method === 'account.remote') {
      if (req.accessKind === 'grant') {
        const who = [
          req.actorDisplayName ? String(req.actorDisplayName) : '',
          req.actorUsername ? `@${String(req.actorUsername)}` : '',
        ].filter(Boolean).join(' ') || String(req.actorUserId || '外部账号');
        return {
          title: '确认跨账号远程连接',
          message: `允许外部账号「${who}」远程访问本机吗？`,
          detail: `对方将可以查看会话并在本机执行操作。\n账号标识：${who}${req.grantId ? `\n授权 ID：${String(req.grantId)}` : ''}\n此次授权持续到连接断开、停止共享或撤销跨账号授权。`,
          cancelLabel: '拒绝',
          confirmLabel: '允许本次连接',
        };
      }
      return {
        title: '确认远程连接',
        message: '允许同一账号下的另一台电脑远程访问本机吗？',
        detail: '对方可以查看会话并在本机执行操作。此次授权持续到连接断开或停止共享。',
        cancelLabel: '拒绝',
        confirmLabel: '允许本次连接',
      };
    }
    const cmdLine = req.command ? `\n命令：${String(req.command)}` : '';
    return {
      title: '确认云端任务在本机执行操作',
      message: `允许云端智能体${formatActionMethodLabel(req.method)}（${formatTierLabel(prompt.tier || 'run')}）`,
      detail: `工作空间：${req.spaceId || '未指定'}\n设备：${req.deviceId || '本机'}\n工作区：${String(req.cwd || '未指定')}\n路径：${req.relativePath || '.'}${cmdLine}\n仅本次请求有效。`,
      cancelLabel: '拒绝',
      confirmLabel: '仅允许这一次',
    };
  },
  'handoff-build-command': (prompt) => {
    const command = String(prompt.command || '');
    const args = Array.isArray(prompt.args) ? prompt.args.map((arg) => String(arg)) : [];
    const fullCommand = args.length > 0 ? `${command} ${args.join(' ')}` : command;
    return {
      title: '确认执行云端同步后的本地构建命令',
      message: `允许在本地工作区执行构建命令：${command}`,
      detail: `工作区：${String(prompt.targetCwd || '未指定')}\n命令：${fullCommand}`,
      cancelLabel: '拒绝',
      confirmLabel: '确认执行',
    };
  },
  'owner-live-share-run-grant': (prompt) => {
    const grant = prompt.grant || {};
    return {
      title: '确认开启本机云端共享（同账号在线联邦）',
      message: '允许同账号的其他在线设备在开启云端共享期间发起本机对话与大肥鱼交互',
      detail: `工作空间：${grant.spaceId || '个人云端中枢'}\n机器标识：${grant.machineId || '本机'}\n仅限同账号本人访问对话与大肥鱼；不放行直接写文件、终端或桌面远控，关闭共享即刻撤销。`,
      cancelLabel: '取消',
      confirmLabel: '确认开启',
    };
  },
};

const MAX_UNSETTLED_NATIVE_DIALOGS = 4;
/** @type {WeakMap<Function, number>} */
const unsettledNativeDialogs = new WeakMap();

/**
 * Prompt the user via native OS dialog (`presentNativeMessageBox`) with the
 * cancel button explicitly pinned to both `defaultId` and `cancelId` (index 0).
 * @param {((options: Record<string, any>) => Promise<{ response?: number, checkboxChecked?: boolean }>) | undefined} presentBox
 * @param {Record<string, any>} prompt
 * @returns {Promise<boolean>}
 */
async function runNativeTrustDialog(presentBox, prompt) {
  const builder = prompt && typeof prompt.kind === 'string' ? NATIVE_PROMPT_BUILDERS[prompt.kind] : null;
  if (!presentBox || !builder) return false;
  const signal = /** @type {AbortSignal | undefined} */ (prompt.signal);
  if (signal?.aborted) return false;
  const currentUnsettled = unsettledNativeDialogs.get(presentBox) || 0;
  if (currentUnsettled >= MAX_UNSETTLED_NATIVE_DIALOGS) return false;
  const spec = builder(prompt);
  unsettledNativeDialogs.set(presentBox, currentUnsettled + 1);
  const releaseDialogSlot = () => {
    const remaining = (unsettledNativeDialogs.get(presentBox) || 1) - 1;
    if (remaining > 0) unsettledNativeDialogs.set(presentBox, remaining);
    else unsettledNativeDialogs.delete(presentBox);
  };
  /** @type {Promise<{ response?: number, checkboxChecked?: boolean }>} */
  let boxPromise;
  try {
    boxPromise = Promise.resolve(presentBox({
      type: 'warning',
      title: spec.title,
      message: spec.message,
      detail: spec.detail,
      buttons: [spec.cancelLabel || '取消', spec.confirmLabel],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }));
  } catch (error) {
    releaseDialogSlot();
    throw error;
  }
  // Track the real OS dialog until it settles (and suppress unhandled rejections after cancellation).
  boxPromise.then(releaseDialogSlot, releaseDialogSlot);
  if (!signal || typeof signal.addEventListener !== 'function') {
    const res = await boxPromise;
    return Boolean(res && res.response === 1);
  }
  /** @type {(() => void) | undefined} */
  let onAbort;
  try {
    const res = await Promise.race([
      boxPromise,
      new Promise((resolve) => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    return Boolean(!signal.aborted && res && res.response === 1);
  } finally {
    if (onAbort && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Capture initial account/server/epoch binding at handoff entry so concurrent
 * sign-out, account switch, or server change aborts rather than acting on the new target.
 * @param {{
 *   session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number } | null,
 *   sessionEpoch?: number,
 *   getActiveSession?: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   getActiveSpaceId?: () => string | null,
 * }} ctx
 * @param {string} methodLabel
 * @returns {{ serverOrigin: string, userId: string, expectedEpoch: number | undefined, activeSpaceId?: string | null }}
 */
function captureHandoffBinding(ctx, methodLabel) {
  if (!ctx.session || typeof ctx.session.serverOrigin !== 'string' || !ctx.session.serverOrigin.trim()) {
    throw createCloudError('CLOUD_NOT_SIGNED_IN', `Cloud sign-in required for ${methodLabel}`);
  }
  const expectedEpoch = typeof ctx.getSessionEpoch === 'function'
    ? ctx.getSessionEpoch()
    : (typeof ctx.session.sessionEpoch === 'number' ? ctx.session.sessionEpoch : ctx.sessionEpoch);
  const live = typeof ctx.getActiveSession === 'function' ? ctx.getActiveSession() : ctx.session;
  if (!live || typeof live.serverOrigin !== 'string' || !live.serverOrigin.trim()) {
    throw createCloudError('CLOUD_NOT_SIGNED_IN', `Cloud sign-in required for ${methodLabel}`);
  }
  return {
    serverOrigin: live.serverOrigin,
    userId: typeof live.userId === 'string'
      ? live.userId
      : (typeof ctx.session.userId === 'string' ? ctx.session.userId : ''),
    expectedEpoch,
    activeSpaceId: ctx.getActiveSpaceId?.(),
  };
}

/**
 * Verify a candidate live or refreshed session still matches the captured handoff binding.
 * @param {{ serverOrigin?: string, userId?: string, sessionEpoch?: number } | null | undefined} candidate
 * @param {{ serverOrigin: string, userId: string, expectedEpoch: number | undefined, activeSpaceId?: string | null }} binding
 */
function assertCandidateMatchesBinding(candidate, binding) {
  if (!candidate || typeof candidate.serverOrigin !== 'string' || !candidate.serverOrigin.trim()) {
    throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed during handoff');
  }
  if (
    binding.expectedEpoch !== undefined
    && candidate.sessionEpoch !== undefined
    && candidate.sessionEpoch !== binding.expectedEpoch
  ) {
    throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session epoch changed during handoff');
  }
  if (candidate.serverOrigin !== binding.serverOrigin) {
    throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud server changed during handoff');
  }
  const candidateUserId = typeof candidate.userId === 'string' ? candidate.userId : '';
  if ((binding.userId || candidateUserId) && candidateUserId !== binding.userId) {
    throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud account changed during handoff');
  }
}

/**
 * Verify `ctx` session & epoch still match the initial handoff binding.
 * @param {{
 *   session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number } | null,
 *   getActiveSession?: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   getActiveSpaceId?: () => string | null,
 * }} ctx
 * @param {{ serverOrigin: string, userId: string, expectedEpoch: number | undefined, activeSpaceId?: string | null }} binding
 */
function assertHandoffSessionUnchanged(ctx, binding) {
  if (ctx.getActiveSpaceId && ctx.getActiveSpaceId() !== binding.activeSpaceId) {
    throw createCloudError('CLOUD_SESSION_CHANGED', 'Active Space changed during handoff');
  }
  if (binding.expectedEpoch !== undefined && typeof ctx.getSessionEpoch === 'function') {
    if (ctx.getSessionEpoch() !== binding.expectedEpoch) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session epoch changed during handoff');
    }
  }
  const live = typeof ctx.getActiveSession === 'function' ? ctx.getActiveSession() : ctx.session;
  assertCandidateMatchesBinding(live, binding);
}

/**
 * Execute an authenticated handoff API call after confirming session identity before and inside `withFreshAuth`.
 * @template T
 * @param {{
 *   session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number } | null,
 *   withFreshAuth?: <R>(fn: (session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<R>) => Promise<R>,
 *   getActiveSession?: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   getActiveSpaceId?: () => string | null,
 * }} ctx
 * @param {{ serverOrigin: string, userId: string, expectedEpoch: number | undefined, activeSpaceId?: string | null }} binding
 * @param {(session: { serverOrigin: string, accessToken: string }) => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function runAuthorizedHandoffCall(ctx, binding, operation) {
  assertHandoffSessionUnchanged(ctx, binding);
  if (typeof ctx.withFreshAuth !== 'function') {
    const live = typeof ctx.getActiveSession === 'function' ? ctx.getActiveSession() : ctx.session;
    assertCandidateMatchesBinding(live, binding);
    return await operation(/** @type {{ serverOrigin: string, accessToken: string }} */ (live));
  }
  return await ctx.withFreshAuth(async (freshSession) => {
    assertCandidateMatchesBinding(freshSession, binding);
    assertHandoffSessionUnchanged(ctx, binding);
    return await operation(freshSession);
  });
}

/**
 * Pull cloud handoff packfile, verify SHA-256 and workspace bounds, restore into
 * isolated/authorized worktree, and run optional local build command after
 * explicit native user confirmation.
 * @param {{
 *   session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number } | null,
 *   sessionEpoch?: number,
 *   getActiveSession?: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   getActiveSpaceId?: () => string | null,
 *   withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<T>) => Promise<T>,
 *   authority: any,
 *   apiClient: { fetchHandoff: (origin: string, token: string, spaceId: string, snapshotId: string) => Promise<any> },
 *   trackTask: (task: { kind: 'cloud-handoff', id: string, method: string, spaceId: string }) => () => void,
 *   confirmNative?: (prompt: Record<string, any>) => Promise<unknown> | unknown,
 * }} ctx
 * @param {Record<string, any>} payload
 */
async function performHandoffToLocal(ctx, payload) {
  if (!isPlainObject(payload)) {
    throw createCloudError('VALIDATION_ERROR', 'handoffToLocal payload must be an object');
  }
  const binding = captureHandoffBinding(ctx, 'handoffToLocal');
  const spaceId = normalizeNonEmptyId(payload.spaceId, 'spaceId', 256);
  const sessionId = normalizeNonEmptyId(payload.sessionId, 'sessionId', 256);
  const snapshotId = normalizeNonEmptyId(payload.snapshotId, 'snapshotId', 256);
  const targetCwd = ctx.authority.resolveAuthorizedCwd(payload.targetRepoPath);
  if (!targetCwd) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'targetRepoPath is outside workspace-authority');
  }

  const rawBuildCommand = typeof payload.runBuildCommand === 'string' && payload.runBuildCommand.trim()
    ? payload.runBuildCommand.trim()
    : '';
  const parsedBuildCommand = rawBuildCommand ? parseSafeBuildCommand(rawBuildCommand) : null;
  if (parsedBuildCommand && typeof ctx.confirmNative !== 'function') {
    throw createCloudError('CLOUD_ACTION_DENIED', 'Native user confirmation is required to run handoff build commands');
  }

  const taskId = `handoff-local-${crypto.randomUUID().slice(0, 8)}`;
  const doneTask = ctx.trackTask({ kind: 'cloud-handoff', id: taskId, method: 'handoffToLocal', spaceId });
  try {
    const remote = await runAuthorizedHandoffCall(
      ctx,
      binding,
      ({ serverOrigin, accessToken }) => ctx.apiClient.fetchHandoff(serverOrigin, accessToken, spaceId, snapshotId),
    );
    assertHandoffSessionUnchanged(ctx, binding);
    if ((remote?.handoffId && remote.handoffId !== snapshotId) || (remote?.spaceId && remote.spaceId !== spaceId)) {
      throw createCloudError('HANDOFF_PAYLOAD_INVALID', 'Handoff receipt does not match this snapshot and Space');
    }
    const decoded = decodeRemoteHandoffPayload(remote);
    // Confirm before touching the destination. The restore checks for new
    // edits after the dialog closes, not just when the download began.
    if (parsedBuildCommand) {
      const decision = await /** @type {(prompt: Record<string, any>) => Promise<unknown> | unknown} */ (ctx.confirmNative)({
        kind: 'handoff-build-command',
        spaceId,
        sessionId,
        snapshotId,
        targetCwd,
        command: parsedBuildCommand.command,
        args: parsedBuildCommand.args,
      });
      const approved = decision === true || (isPlainObject(decision) && decision.approved === true);
      if (!approved) {
        throw createCloudError('CLOUD_ACTION_DENIED', 'User declined native confirmation for handoff build command');
      }
      assertHandoffSessionUnchanged(ctx, binding);
    }
    const restored = await handoffSnapshot.restoreToWorktree({
      targetWorktreePath: targetCwd,
      packBuffer: decoded.packBuffer,
      expectedBundleSha256: decoded.bundleSha256,
      snapshotCommitSha: decoded.snapshotCommitSha,
      refName: decoded.refName,
      expectedBaseSha: decoded.expectedBaseSha,
      requireUntouched: true,
      workspaceAuthority: ctx.authority,
    });
    assertHandoffSessionUnchanged(ctx, binding);
    const buildResult = parsedBuildCommand ? await runLocalBuildCommand(targetCwd, rawBuildCommand) : null;
    return { ...restored, spaceId, sessionId, snapshotId, buildResult };
  } finally {
    doneTask();
  }
}

/** @param {any} uploaded @param {string} spaceId @param {string} stageBundleSha256 */
function confirmedHandoffId(uploaded, spaceId, stageBundleSha256) {
  const handoffId = uploaded?.handoffId || uploaded?.id;
  if (typeof handoffId !== 'string' || !handoffId.trim() || uploaded.ok === false
      || (uploaded.spaceId && uploaded.spaceId !== spaceId)
      || (uploaded.status && uploaded.status !== 'staged')
      || (uploaded.bundleSha256 && uploaded.bundleSha256 !== stageBundleSha256)) {
    throw createCloudError('HANDOFF_UPLOAD_FAILED', 'Cloud did not confirm the staged repository snapshot');
  }
  return handoffId;
}

/**
 * Capture lossless snapshot of `sourceRepoPath` and upload packfile to Wisle-Cloud.
 * @param {{
 *   session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number } | null,
 *   sessionEpoch?: number,
 *   getActiveSession?: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   getActiveSpaceId?: () => string | null,
 *   withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<T>) => Promise<T>,
 *   authority: any,
 *   apiClient: { uploadHandoff: (origin: string, token: string, spaceId: string, body: any) => Promise<any> },
 *   trackTask: (task: { kind: 'cloud-handoff', id: string, method: string, spaceId: string }) => () => void,
 * }} ctx
 * @param {Record<string, any>} payload
 */
async function performHandoffToCloud(ctx, payload) {
  if (!isPlainObject(payload)) {
    throw createCloudError('VALIDATION_ERROR', 'handoffToCloud payload must be an object');
  }
  const binding = captureHandoffBinding(ctx, 'handoffToCloud');
  const spaceId = normalizeNonEmptyId(payload.spaceId, 'spaceId', 256);
  const sessionId = normalizeNonEmptyId(payload.sessionId, 'sessionId', 256);
  const sourceCwd = ctx.authority.resolveAuthorizedCwd(payload.sourceRepoPath);
  if (!sourceCwd) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'sourceRepoPath is outside workspace-authority');
  }

  const snapshotId = typeof payload.snapshotId === 'string' && payload.snapshotId.trim()
    ? normalizeNonEmptyId(payload.snapshotId, 'snapshotId', 128)
    : `snap-${crypto.randomUUID().slice(0, 12)}`;
  const taskId = `handoff-cloud-${crypto.randomUUID().slice(0, 8)}`;
  const doneTask = ctx.trackTask({ kind: 'cloud-handoff', id: taskId, method: 'handoffToCloud', spaceId });
  try {
    const branch = (await execGitOrThrow(sourceCwd, ['branch', '--show-current'])).stdout.trim() || 'HEAD';
    const captured = await handoffSnapshot.captureSnapshot({
      repoPath: sourceCwd,
      snapshotId,
      workspaceAuthority: ctx.authority,
    });
    // The immutable pack is in memory. Drop our private ref with an
    // expected-OID guard even if the network request will be rejected.
    await handoffSnapshot.releaseSnapshot({
      repoPath: sourceCwd, snapshotId, expectedOid: captured.snapshotCommitSha, workspaceAuthority: ctx.authority,
    });
    assertHandoffSessionUnchanged(ctx, binding);
    const envelope = JSON.stringify({
      format: 'wisle-git-pack-v1',
      snapshotId: captured.snapshotId,
      refName: captured.refName,
      baseSha: captured.baseSha,
      snapshotCommitSha: captured.snapshotCommitSha,
      bundleSha256: captured.bundleSha256,
      fingerprint: captured.fingerprint,
      packBase64: captured.packBuffer.toString('base64'),
    });
    const baseCommitSha = captured.baseSha || 'unborn';
    const untrackedFiles = /** @type {any[]} */ ([]);
    const stageBundleSha256 = crypto.createHash('sha256').update(
      JSON.stringify({
        baseCommitSha,
        patchPayload: envelope,
        untrackedFiles,
      }),
      'utf8',
    ).digest('hex');

    const uploadBody = {
      logicalRepoKey: typeof payload.logicalRepoKey === 'string' && payload.logicalRepoKey.trim()
        ? payload.logicalRepoKey.trim()
        : path.basename(sourceCwd),
      branch,
      baseCommitSha,
      patchPayload: envelope,
      bundleSha256: stageBundleSha256,
    };
    const uploaded = await runAuthorizedHandoffCall(
      ctx,
      binding,
      ({ serverOrigin, accessToken }) => ctx.apiClient.uploadHandoff(serverOrigin, accessToken, spaceId, uploadBody),
    );
    assertHandoffSessionUnchanged(ctx, binding);
    const handoffId = confirmedHandoffId(uploaded, spaceId, stageBundleSha256);
    return {
      ok: true,
      status: 'staged',
      spaceId,
      sessionId,
      handoffId,
      branch,
      baseCommitSha,
      expiresAtMs: uploaded.expiresAtMs,
      snapshotId: captured.snapshotId,
      snapshotCommitSha: captured.snapshotCommitSha,
      bundleSha256: captured.bundleSha256,
      stagedFiles: captured.stagedFiles,
      unstagedFiles: captured.unstagedFiles,
      untrackedFiles: captured.untrackedFiles,
    };
  } finally {
    doneTask();
  }
}

/**
 * Create a FIFO serial fence that orders auth state transitions (sign-in, sign-out,
 * account switch) against workspace-move publish CAS commits so no commit can race
 * an in-flight account change.
 */
function createAuthEpochFence() {
  let tail = Promise.resolve();
  return {
    /**
     * @template T
     * @param {() => Promise<T> | T} fn
     * @returns {Promise<T>}
     */
    run(fn) {
      const next = tail.then(() => fn(), () => fn());
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

/**
 * Verify that live auth state (`authEpoch`, `signedIn`, `accountId`/`userId`, `serverOrigin`)
 * has not drifted from the snapshot captured at move start.
 * @param {{ authEpoch: number, signedIn: boolean, accountId: string | null, serverOrigin: string | null }} expected
 * @param {{ authEpoch: number, signedIn: boolean, accountId: string | null, serverOrigin: string | null }} live
 */
function assertAuthEpochCasUnchanged(expected, live) {
  if (!live || typeof live.authEpoch !== 'number') {
    throw createCloudError('MOVE_AUTH_EPOCH_CONFLICT', 'Live auth state unavailable at pre-publish CAS fence');
  }
  if (live.authEpoch !== expected.authEpoch) {
    throw createCloudError(
      'MOVE_AUTH_EPOCH_CONFLICT',
      `Auth epoch drifted before publish (expected ${expected.authEpoch}, got ${live.authEpoch})`,
    );
  }
  if (expected.signedIn && !live.signedIn) {
    throw createCloudError('MOVE_AUTH_EPOCH_CONFLICT', 'Cloud account signed out before workspace move commit');
  }
  if ((expected.accountId || live.accountId) && expected.accountId !== live.accountId) {
    throw createCloudError('MOVE_AUTH_EPOCH_CONFLICT', 'Cloud account switched before workspace move commit');
  }
  if ((expected.serverOrigin || live.serverOrigin) && expected.serverOrigin !== live.serverOrigin) {
    throw createCloudError('MOVE_AUTH_EPOCH_CONFLICT', 'Cloud server origin changed before workspace move commit');
  }
}

module.exports = {
  DAY_MS,
  RUN_DEFAULT_ALLOWLIST,
  resolveStandingGrantScope,
  runNativeTrustDialog,
  createAuthEpochFence,
  assertAuthEpochCasUnchanged,
  performHandoffToLocal,
  performHandoffToCloud,
};
