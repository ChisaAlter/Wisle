'use strict';

const MAX_FILE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_NAME_LENGTH = 255;

const HOST_RPC_METHODS = new Set([
  'host.describe', 'host.listDirectory', 'host.createDirectory',
  'session.list', 'session.search', 'session.create', 'session.ensureBlank', 'session.history', 'session.projections',
  'session.models', 'session.selectModel', 'session.rename', 'session.fork', 'session.prompt',
  'session.attachment', 'session.updateQueue', 'session.cancel', 'session.delete', 'session.blankReuse',
  'subagent.list', 'subagent.history', 'subagent.prompt', 'subagent.interrupt',
  'workspace.list', 'workspace.create', 'workspace.rename', 'workspace.delete',
  'workspace.insertBefore', 'workspace.insertSessionBefore',
  'workspace.archiveSession', 'workspace.unarchiveSession',
  'workspace.pinSession', 'workspace.unpinSession',
  'skill.list', 'agentPreset.list', 'agentPreset.select', 'llm.models', 'llm.providers',
  'workspaceFiles.list', 'workspaceFiles.read', 'workspaceFiles.stat', 'workspaceFiles.readImage',
  'fileReferences.list', 'sessionReferenceResolver.candidates', 'fileUploads.upload',
  'sessionStatus.mark',
  'permissionPresets.catalog', 'permissionPresets.set',
  'userQuestions.answer',
  'mcpServers.list', 'mcpServers.upsert', 'mcpServers.delete', 'mcpServers.setEnabled',
  'mcpServers.retry', 'mcpServers.test', 'mcpServers.authorize',
  'skillInventory.list', 'skillInventory.get', 'skillInventory.create', 'skillInventory.update',
  'skillInventory.delete', 'skillInventory.setInvocation', 'skillInventory.searchHub', 'skillInventory.installHub',
  'pluginInventory.list', 'pluginManager.listPlugins', 'pluginManager.listBundles',
  'pluginManager.registries', 'pluginManager.inspect', 'pluginManager.setPluginEnabled',
  'pluginManager.setBundleEnabled', 'pluginManager.installBundle', 'pluginManager.removeBundle',
  'pluginManager.cancelInstall', 'pluginManager.waitForInstall',
  'settings.describe', 'settings.update', 'settings.replace', 'settings.mutate',
  'credentials.describe', 'credentials.set', 'credentials.unset',
  'account.getState', 'account.getProfile', 'account.getBalance', 'account.getUnnotifiedBonuses',
  'account.ackBonusNotified', 'account.getNotifications', 'account.getNotificationContent',
  'account.reportNotificationEvent', 'account.hasRunningAccountTasks', 'account.cancelSignIn',
  'account.signOut', 'account.startSignIn', 'account.completeSignIn',
  'commands/list', 'commands/execute', 'conversation.next-prompt',
  'dshBots.rpc',
]);

/** Read-only Whale Bots RPC methods allowed for `host.dshBots.read` (no native prompt). */
const DSH_BOTS_READ_METHODS = new Set([
  'bots.list', 'bots.get', 'bots.roster',
  'bots.agentChoices', 'bots.workerAgents',
  'bots.chats', 'bots.chats.own', 'bots.chats.search', 'bots.chatTree', 'bots.activity',
  'bots.avatar.read', 'bots.soul.read', 'bots.files.list', 'bots.files.read',
  'bots.memory.list', 'bots.memory.read', 'bots.memory.search', 'bots.memory.teamRead', 'bots.memory.team.read',
  'bots.items.list', 'bots.items.detail', 'bots.items.show', 'bots.items.owner.list', 'bots.items.owner.show',
  'bots.work.list', 'bots.work.diff', 'bots.upNext.list', 'bots.request.outcome', 'bots.models',
  'bots.projects.list', 'bots.projects.history',
  'bots.taskDeck.standing.list', 'bots.taskDeck.standing.detail', 'bots.taskDeck.task.detail', 'bots.taskDeck.work.diff',
  'bots.crew.list', 'bots.crew.candidates',
  'bots.automations.list', 'bots.automations.claims',
  'bots.groups.list', 'bots.groups.read', 'bots.groups.messages', 'bots.groups.items',
  'bots.budget.get', 'bots.budget.usage', 'bots.decisions.read',
  'bots.prompt.inspect', 'bots.prompt.diff',
  'bots.tools.list', 'bots.tools.details', 'bots.tools.problems',
  'bots.connectors', 'bots.connectors.list', 'bots.connectors.routes', 'bots.connectors.webhooks.list',
  'bots.voice.state', 'bots.writableDirs.validate',
  'bots.access.list', 'bots.permissions.resolved',
]);

/** Mutating Whale Bots RPC methods allowed for `host.dshBots.mutate` (gated by Owner Live-Share Run Grant). */
const DSH_BOTS_MUTATE_METHODS = new Set([
  'bots.chat.open', 'bots.chat.reset', 'bots.chat.delete', 'bots.chats.seen', 'bots.chats.unseen', 'bots.chats.sweepQuiet',
  'bots.upNext.seen', 'bots.upNext.unseen', 'bots.session.start',
  'bots.kickoff.retry', 'bots.kickoff.dismiss', 'bots.sendRunAgain', 'bots.takeOver',
  'bots.avatar.upload',
  'bots.files.write', 'bots.soul.write',
  'bots.memory.add', 'bots.memory.edit', 'bots.memory.teamWrite', 'bots.memory.team.write',
  'bots.items.owner.opened',
  'bots.items.ownerComment', 'bots.items.ownerStatus', 'bots.items.ownerSnooze', 'bots.items.ownerReassign',
  'bots.items.owner.comment', 'bots.items.owner.status', 'bots.items.owner.snooze',
  'bots.items.owner.reassign', 'bots.items.owner.review',
  'bots.groups.send', 'bots.groups.stop', 'bots.groups.approvePlan', 'bots.groups.newThread',
  'bots.groups.create', 'bots.groups.rename',
  'bots.projects.continue',
  'bots.taskDeck.standing.toggle', 'bots.taskDeck.standing.runNow', 'bots.taskDeck.standing.create', 'bots.taskDeck.standing.delete',
  'bots.taskDeck.work.merge', 'bots.taskDeck.work.discard',
  'bots.automations.create', 'bots.automations.update', 'bots.automations.delete',
  'bots.automations.runNow', 'bots.automations.cancelWait',
  'bots.lookAround.set', 'bots.lookAround.lookNow',
  'bots.budget.set', 'bots.decisions.append',
  'bots.crew.adopt', 'bots.crew.release',
  'bots.skill.recordDraft', 'bots.skill.recordSave',
  'bots.access.decide', 'bots.update', 'bots.work.stop', 'bots.work.merge', 'bots.work.discard',
]);

/** High-risk Bot admin methods permanently blocked from remote callers. */
const DSH_BOTS_BLOCKED_METHODS = Object.freeze(new Set([
  'bots.delete', 'bots.settings.set', 'bots.settings.update', 'bots.connectors.update',
  'bots.tools.add', 'bots.tools.update', 'bots.tools.remove',
  'bots.connectors.setRoute', 'bots.connectors.setTaskEnabled',
  'bots.connectors.webhooks.create', 'bots.connectors.webhooks.delete',
]));

/** Combined safe read/mutate subset allowed over loopback `/dsh-bots/rpc` (excludes blocked admin methods). */
const DSH_BOTS_RPC_METHODS = new Set([
  ...DSH_BOTS_READ_METHODS,
  ...DSH_BOTS_MUTATE_METHODS,
]);

/** Cloud Share `read-only` session tunnel RPC methods. */
const CLOUD_SHARE_SESSION_READ_METHODS = new Set([
  'host.session.page', 'host.session.projections', 'host.session.catalog',
]);

/** Cloud Share `run` session tunnel RPC methods. */
const CLOUD_SHARE_SESSION_RUN_METHODS = new Set([
  'host.session.create', 'host.session.ensureBlank', 'host.session.prompt', 'host.session.cancel',
  'host.session.rename', 'host.session.selectModel',
  'host.workspace.pinSession', 'host.workspace.unpinSession',
  'host.workspace.archiveSession', 'host.workspace.unarchiveSession',
  'host.sessionStatus.mark',
]);

/** @type {Record<string, string>} */
const DSH_BOTS_RPC_WIRE_ALIAS = {
  'bots.items.detail': 'bots.items.owner.show',
  'bots.items.ownerComment': 'bots.items.owner.comment',
  'bots.items.ownerStatus': 'bots.items.owner.status',
  'bots.items.ownerSnooze': 'bots.items.owner.snooze',
  'bots.items.ownerReassign': 'bots.items.owner.reassign',
  'bots.groups.messages': 'bots.groups.read',
};

/** @type {Record<string, string>} */
const HOST_RPC_ALIAS = {
  'session.history': 'session/page',
  'session.models': 'session/modelCatalog',
  'host.listDirectory': 'directoryPicker/list',
  'host.createDirectory': 'directoryPicker/createDirectory',
  'agentPreset.list': 'agentPresets/list',
  'agentPreset.select': 'agentPresets/select',
  'conversation.next-prompt': 'conversation.next-prompt',
};

/** 0.1.2 Typert wire names. `session.list` is `_request` because the Host method is `list(_request, signal)`. */
/** @type {Record<string, string>} */
const HOST_RPC_ARG_WIRE = {
  'session.list': '_request', 'host.describe': '_request',
  'session.search': 'request', 'session.create': 'request', 'session.ensureBlank': 'request', 'session.selectModel': 'request',
  'session.rename': 'request', 'session.fork': 'request', 'session.delete': 'request',
  'session.blankReuse': 'request',
  'session.prompt': 'request', 'session.attachment': 'request', 'session.updateQueue': 'request',
  'session.cancel': 'request', 'session.history': 'request', 'session.projections': 'request',
  'workspace.list': 'request', 'workspace.create': 'request', 'workspace.rename': 'request',
  'workspace.delete': 'request', 'workspace.insertBefore': 'request', 'workspace.insertSessionBefore': 'request',
  'workspace.archiveSession': 'request', 'workspace.unarchiveSession': 'request',
  'workspace.pinSession': 'request', 'workspace.unpinSession': 'request',
  'permissionPresets.set': 'request',
  'mcpServers.upsert': 'request', 'mcpServers.delete': 'request', 'mcpServers.setEnabled': 'request',
  'mcpServers.retry': 'request', 'mcpServers.test': 'request', 'mcpServers.authorize': 'request',
  'skillInventory.list': 'request', 'skillInventory.get': 'request', 'skillInventory.create': 'request',
  'skillInventory.update': 'request', 'skillInventory.delete': 'request',
  'skillInventory.setInvocation': 'request', 'skillInventory.searchHub': 'request', 'skillInventory.installHub': 'request',
};

/**
 * Validate base64 string and exact decoded byte budget for non-image file uploads.
 * @param {unknown} rawData
 * @returns {string}
 */
function validateEncodedFileData(rawData) {
  if (typeof rawData !== 'string') {
    throw new Error('上传文件数据必须是 Base64 字符串');
  }
  const maxEncodedChars = Math.ceil((MAX_FILE_UPLOAD_BYTES * 4) / 3) + 64 * 1024;
  if (rawData.length > maxEncodedChars) {
    throw new Error('上传文件大小超出允许范围（1 B 至 10 MiB），请重新选择。');
  }
  const clean = rawData.replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('上传文件不是有效的 Base64 编码');
  }
  const bytes = Buffer.from(clean, 'base64');
  if (bytes.length <= 0 || bytes.length > MAX_FILE_UPLOAD_BYTES) {
    throw new Error('上传文件大小超出允许范围（1 B 至 10 MiB），请重新选择。');
  }
  return clean;
}

/**
 * @param {unknown} rawName
 * @returns {string | undefined}
 */
function sanitizeUploadFileName(rawName) {
  if (rawName === undefined || rawName === null) return undefined;
  if (typeof rawName !== 'string') {
    throw new Error('上传文件名格式无效，请重命名后重试。');
  }
  const trimmed = rawName.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_UPLOAD_NAME_LENGTH || /[/\\]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error('上传文件名不能包含路径分隔符或超过 255 个字符，请重命名后重试。');
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32 || trimmed.charCodeAt(i) === 127) {
      throw new Error('上传文件名包含非法字符，请重命名后重试。');
    }
  }
  return trimmed;
}

/**
 * Normalize & validate payload for `fileUploads.upload`.
 * @param {unknown} payload
 * @returns {{ args: { agentId: string, request: { data: string, name?: string } } }}
 */
function validateFileUploadPayload(payload) {
  const root = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? /** @type {Record<string, unknown>} */ (payload) : {};
  const args = root.args && typeof root.args === 'object' && !Array.isArray(root.args)
    ? /** @type {Record<string, unknown>} */ (root.args) : root;
  const req = args.request && typeof args.request === 'object' && !Array.isArray(args.request)
    ? /** @type {Record<string, unknown>} */ (args.request) : args;
  const agentId = typeof args.agentId === 'string' && args.agentId.trim()
    ? args.agentId.trim()
    : (typeof args.sessionId === 'string' ? args.sessionId.trim() : '');
  if (!agentId) {
    throw new Error('fileUploads.upload 缺少会话 agentId');
  }
  const data = validateEncodedFileData(req.data);
  const name = sanitizeUploadFileName(req.name);
  return {
    args: {
      agentId,
      request: name ? { data, name } : { data },
    },
  };
}

/**
 * Validate a single structured answer entry from user-questions / permission-approval / plan-review.
 * @param {unknown} entry
 * @returns {{ id: string, selected: string[], custom?: string }}
 */
function sanitizeQuestionAnswerItem(entry) {
  const item = entry && typeof entry === 'object' && !Array.isArray(entry)
    ? /** @type {Record<string, unknown>} */ (entry) : null;
  const id = typeof item?.id === 'string' ? item.id.trim() : '';
  if (!item || !id || !Array.isArray(item.selected)) {
    throw new Error('问题回答条目格式无效');
  }
  /** @type {string[]} */
  const selected = [];
  for (const label of item.selected) {
    if (typeof label !== 'string') {
      throw new Error('问题选项值必须是字符串');
    }
    selected.push(label);
  }
  if (typeof item.custom === 'string') {
    return { id, selected, custom: item.custom };
  }
  return { id, selected };
}

/**
 * Build `$events/result` outcome payload for approvals, plan reviews, and interactive user questions.
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function buildRemoteEventOutcome(value) {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value) : null;
  if (!record) {
    throw new Error('approval outcome 无效');
  }
  if (record.cancelled === true) {
    return {
      kind: 'rejected',
      error: { name: 'UserQuestionError', code: 'ASK_CANCELLED', message: 'the user cancelled ask_user_question' },
    };
  }
  if (Array.isArray(record.answers) && record.answers.length > 0) {
    return {
      kind: 'result',
      value: { answers: record.answers.map(sanitizeQuestionAnswerItem) },
    };
  }
  const outcome = record.outcome;
  if (typeof outcome === 'string' && ['allowed-once', 'rejected'].includes(outcome)) {
    return { kind: 'result', value: outcome };
  }
  throw new Error('approval outcome 无效');
}

module.exports = {
  HOST_RPC_METHODS,
  DSH_BOTS_READ_METHODS,
  DSH_BOTS_MUTATE_METHODS,
  DSH_BOTS_BLOCKED_METHODS,
  DSH_BOTS_RPC_METHODS,
  DSH_BOTS_RPC_WIRE_ALIAS,
  CLOUD_SHARE_SESSION_READ_METHODS,
  CLOUD_SHARE_SESSION_RUN_METHODS,
  HOST_RPC_ALIAS,
  HOST_RPC_ARG_WIRE,
  validateFileUploadPayload,
  buildRemoteEventOutcome,
};
