// Runtime diagnostics can contain file paths, provider payloads and account
// details. Only known outcome codes belong in a conversation or teammate row.
const descriptions = {
  ENTITY_TRANSFER_IN_PROGRESS: '当前会话还有一次切换正在进行，请稍后再试',
  TRANSFER_NOT_FOUND: '未找到本次切换记录，请重试',
  AUTH_REQUIRED: '请重新登录原账号',
  AUTH_EXPIRED: '登录已过期，请重新登录',
  CONNECTION_CHANGED: '连接已更新，请从当前会话重新选择运行位置',
  SPACE_CHANGED: '当前空间已切换，请切回原空间再试',
  SWITCH_SCOPE_MISMATCH: '请先切回原账号和空间',
  INSUFFICIENT_CREDITS: '云端点数不足，请在设置中补充点数',
  CLOUD_TIMEOUT: '云端沙箱响应超时',
  CLOUD_OFFLINE: '云端连接已断开，请检查网络',
  RUNTIME_UNAVAILABLE: '云端暂时无法连接，请稍后重试',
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

export function switchFailureText(result, fallback = '目标环境暂时不可用，请检查连接') {
  const code = result?.lastErrorCode || result?.code || result?.errorCode;
  return Object.hasOwn(descriptions, code) ? descriptions[code] : fallback;
}
