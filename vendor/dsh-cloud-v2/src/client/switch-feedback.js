// Runtime diagnostics can contain file paths, provider payloads and account
// details. Only known outcome codes belong in a conversation or teammate row.
const descriptions = {
  ENTITY_TRANSFER_IN_PROGRESS: '当前会话还有一次切换正在进行，请稍后再试',
  TRANSFER_NOT_FOUND: '未找到本次切换记录，请重试',
  AUTH_REQUIRED: '请重新登录原账号',
  AUTH_EXPIRED: '登录已过期，请重新登录',
  AUTH_REVOKED: '登录已失效，请重新登录',
  OAUTH_REFRESH_REVOKED: '登录授权已失效，请重新登录',
  INVALID_GRANT: '登录授权已过期，请重新登录',
  UNAUTHORIZED: '登录状态已失效，请重新登录',
  FORBIDDEN: '当前账号无权访问目标服务，请检查账号权限',
  DEVICE_REVOKED: '当前设备授权已撤销，请重新登录',
  CONNECTION_CHANGED: '连接已更新，请从当前会话重新选择运行位置',
  SPACE_CHANGED: '当前空间已切换，请切回原空间再试',
  SPACE_ACCESS_DENIED: '请确认你仍是这个空间的成员',
  SPACE_ID_REQUIRED: '请先选择要使用的云端空间',
  SWITCH_SCOPE_MISMATCH: '请先切回原账号和空间',
  INSUFFICIENT_CREDITS: '云端点数不足，请在设置中补充点数',
  CLOUD_TIMEOUT: '云端沙箱响应超时',
  CLOUD_OFFLINE: '云端连接已断开，请检查网络',
  RUNTIME_UNAVAILABLE: '云端暂时无法连接，请稍后重试',
  RUNTIME_NOT_RUNNING: '云端已暂停，请先启动云端或移回本机',
  RUNTIME_STOPPED: '云端已暂停，请先启动云端或移回本机',
  RUNTIME_SLEEPING: '云端已休眠，请先启动云端或移回本机',
  RUNTIME_STARTING: '云端正在启动，请稍后重试',
  MODEL_CATALOG_NOT_READY: '目标环境的模型列表尚未就绪，请稍后重试',
  MODEL_CATALOG_EMPTY: '目标云端暂无可用模型，请先在云端空间配置模型后重试',
  TARGET_MODEL_UNAVAILABLE: '目标环境暂无可用模型，请先在目标环境配置模型后重试',
  MODEL_SYNC_CREDENTIAL_FAILED: '同步本机模型凭据失败，请稍后重试',
  MODEL_SYNC_SETTINGS_FAILED: '同步本机模型配置失败，请稍后重试',
  MODEL_SYNC_UNSUPPORTED: '目标环境不支持写入模型配置',
  TEAM_SPACE_BLOCKED: '团队共享空间不支持自动同步个人本机模型凭据',
  V1_ACTIVATION_TIMEOUT: '云端激活耗时较长，请重试加载',
  UI_HYDRATION_TIMEOUT: '目标会话加载超时，请重试加载',
  HYDRATION_CATALOG_NOT_READY: '目标环境的模型列表尚未就绪，请重试加载',
  HYDRATION_MODEL_UNAVAILABLE: '目标环境的模型配置尚未就绪，请重试加载',
  HYDRATION_MODEL_UNRESOLVABLE: '目标环境缺少可用模型配置，请重试加载',
  HYDRATION_MODEL_MISMATCH: '目标会话模型配置校验未通过，请重试加载',
  HYDRATION_HISTORY_INCOMPLETE: '目标会话历史尚未同步完整，请重试加载',
  SSRF_PRIVATE_IP_BLOCKED: '这是内网地址，请先在设置中确认信任该私有网络服务',
  SSRF_LOOPBACK_BLOCKED: '禁止连接未授权的本地回环地址',
  SSRF_LOOPBACK_ORIGIN_DENIED: '禁止连接未授权的本地回环地址',
  SSRF_REDIRECT_BLOCKED: '目标云端发生了未授权跳转，已阻止连接',
  SSRF_IMDS_BLOCKED: '禁止连接云元数据服务地址',
  SSRF_RESERVED_IP_BLOCKED: '禁止连接保留地址或组播地址',
  SSRF_INSECURE_HTTP_BLOCKED: '请使用受信任的 HTTPS 地址连接外部云端',
  SSRF_TIMEOUT: '连接目标云端超时，请检查网络或代理设置',
  SSRF_DNS_EMPTY: '无法解析目标云端域名，请检查网络或 DNS 设置',
  PROXY_CONNECT_FAILED: '代理连接失败，请检查代理配置和网络',
  INSECURE_ORIGIN: '请使用受信任的 HTTPS 地址连接外部云端',
  CAPABILITY_UNAVAILABLE: '目标环境暂不支持这次切换，请检查服务端版本',
  SESSION_BUSY: '请等待当前回复结束，或先停止生成',
  SESSION_EMPTY: '请先在当前会话中发送一条消息',
  MANAGED_SESSION: '请从队友卡片切换整个队友',
  SESSION_LOG_CONFLICT: '对话内容已变化，请重新加载会话',
  ATTACHMENT_INVALID: '有附件未能通过校验，请检查原文件',
  ATTACHMENT_MISSING: '缺少对话所需的附件，请检查原文件',
  ATTACHMENT_LIMIT: '附件超过迁移限制，请检查附件大小',
  WORKSPACE_UNSAFE_PATH: '项目中有无法安全迁移的路径，请检查链接和文件权限',
  WORKSPACE_CHANGED: '项目文件仍在变化，请等待写入结束',
  WORKSPACE_FILE_LIMIT: '项目超过迁移限制，请检查文件数量和大小',
  WORKSPACE_DIGEST_MISMATCH: '项目文件校验失败，请重新检查原项目',
  WORKSPACE_SNAPSHOT_MISSING: '缺少原项目的文件快照，请检查原项目',
  WORKSPACE_ORIGIN_MISMATCH: '本机项目目录已变化，请恢复原目录后重试',
  WORKSPACE_LOCAL_CHANGES: '本机项目有改动，请先备份改动并恢复迁出时的文件，再重试',
  WORKSPACE_SESSION_MISSING: '项目还未载入目标会话，请重新加载',
  WORKTREE_CLEANUP_PENDING: '上一次切换的工作树仍在清理中，请稍后重试',
  WORKTREE_SYMLINK_ESCAPE: '项目包含指向工作区外的符号链接，已阻止迁移',
  WORKTREE_GIT_DIR_FORBIDDEN: '项目变更尝试修改 .git 目录，已阻止迁移',
  WORKTREE_SYMLINK_TARGET: '项目包含不可安全覆盖的符号链接，已阻止迁移',
  SECRET_SCAN_BLOCKED: '项目包含敏感信息，请移除后重试',
  ACTIVE_AUTOMATION_BLOCKED: '请先暂停队友的自动任务和消息渠道',
  BOT_SWITCH_BLOCKED_ACTIVE_GROUP: '请先结束队友正在参与的群聊',
  BOT_SWITCH_BLOCKED_ACTIVE_WORKER: '请先等待队友的后台任务结束',
  BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT: '请先结束队友的其他对话',
  BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER: '请检查队友的消息渠道配置，断开正在使用的渠道后重试',
  BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET: '队友文件中有敏感信息，请先移除',
  DAEMON_PLACEMENT_UNAVAILABLE: '本机服务未就绪，请重新连接',
  VERIFICATION_FAILED: '目标内容未能通过校验，请检查原会话和文件',
};

export function extractErrorCode(result, depth = 0) {
  if (!result || typeof result !== 'object' || depth > 4) return null;
  const candidates = [
    result.lastErrorCode,
    result.code,
    result.errorCode,
    result.error?.code,
    result.probe?.reasonCode,
  ].filter((c) => typeof c === 'string' && c.trim().length > 0);
  const known = candidates.find((c) => Object.hasOwn(descriptions, c));
  if (known) return known;
  if (result.cause && typeof result.cause === 'object') {
    const nested = extractErrorCode(result.cause, depth + 1);
    if (nested && (Object.hasOwn(descriptions, nested) || !candidates.length)) return nested;
  }
  return candidates[0] ?? null;
}

export function switchFailureText(result, fallback = '目标环境暂时不可用，请检查连接') {
  const code = extractErrorCode(result);
  return code && Object.hasOwn(descriptions, code) ? descriptions[code] : fallback;
}

const READINESS_STAGE_LABELS = Object.freeze({
  RUNTIME_NOT_RUNNING: '正在启动云端…',
  RUNTIME_STOPPED: '正在启动云端…',
  RUNTIME_SLEEPING: '正在启动云端…',
  RUNTIME_STARTING: '正在启动云端…',
  MODEL_CATALOG_NOT_READY: '等待云端模型…',
  SYNCING_MODELS: '正在同步模型…',
  SESSION_NOT_READY: '正在准备会话…',
});

const TRANSFER_STATE_LABELS = Object.freeze({
  FREEZING: '正在打包会话…',
  FROZEN: '正在打包会话…',
  TRANSFERRING: '正在同步会话…',
  STAGED: '正在同步会话…',
  VERIFIED: '正在同步会话…',
  COMMITTING: '正在激活目标…',
  COMMITTED: '正在激活目标…',
  ACTIVATING: '正在激活目标…',
  AWAITING_HYDRATION_PRE_COMMIT: '正在加载会话…',
  COMMITTED_PENDING_HYDRATION: '正在加载会话…',
});

export function transferStageLabel(lifecycleInfo, fallbackDstName = '云端') {
  const transfer = lifecycleInfo?.transfer;
  if (transfer?.cancelling === true) return '正在取消…';
  const state = transfer?.state;
  const reason = transfer?.readinessReasonCode;
  if (state === 'PREFLIGHT' && typeof reason === 'string' && Object.hasOwn(READINESS_STAGE_LABELS, reason)) {
    return READINESS_STAGE_LABELS[reason];
  }
  if (typeof state === 'string' && Object.hasOwn(TRANSFER_STATE_LABELS, state)) {
    return TRANSFER_STATE_LABELS[state];
  }
  const dstKind = lifecycleInfo?.dstKind ?? transfer?.dstKind;
  if (dstKind === 'local') return '正在移回本机…';
  const dstName = lifecycleInfo?.dstDisplayName || fallbackDstName || '云端';
  return `正在移到 ${dstName}…`;
}
