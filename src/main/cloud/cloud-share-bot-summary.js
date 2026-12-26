'use strict';

/**
 * Bounded Bot catalog summary projection and managed-bot session index helpers
 * shared between `cloud-share-streams.js`, `cloud-share-delta.js`, and `cloud-share-bridge.js`.
 */

const BOT_SUMMARY_PASSTHROUGH_KEYS = Object.freeze([
  'sidebarOrder', 'createdAt', 'updatedAt', 'lastActiveAt',
  'avatar', 'avatarColor', 'dotState', 'chatDotState',
  'unread', 'needsYouCount', 'upNextCount', 'muted',
  'chatSessionId', 'homeSessionId', 'activeRawSessionId', 'chatPaneKey',
  'agent', 'model', 'reasoningEffort', 'permissionMode',
  'lookAroundEnabled', 'lookAroundInterval',
]);

const USAGE_LIMIT_KEYS = Object.freeze(['place', 'text', 'at']);
const WORKER_COUNT_KEYS = Object.freeze(['permission', 'working', 'failed', 'queued', 'sleeping', 'total']);
const KICKOFF_SUMMARY_KEYS = Object.freeze(['status', 'step', 'failure', 'attemptId', 'sessionId', 'updatedAt']);

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value @param {number} maxLen @returns {string | undefined} */
function boundStr(value, maxLen) {
  if (typeof value !== 'string') return undefined;
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

/** @param {Record<string, any>} target @param {string} key @param {unknown} val @param {number} maxLen */
function assignScalarBounded(target, key, val, maxLen) {
  if (typeof val === 'string') target[key] = boundStr(val, maxLen);
  else if (typeof val === 'number' || typeof val === 'boolean' || val === null) target[key] = val;
}

/** @param {unknown} value @returns {Record<string, any> | string | undefined} */
function sanitizeActivityLine(value) {
  if (typeof value === 'string') return boundStr(value, 160);
  if (!isRecord(value)) return undefined;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isRecord(v) && (k === 'place' || k === 'wait')) {
      /** @type {Record<string, any>} */
      const sub = {};
      for (const [sk, sv] of Object.entries(v)) assignScalarBounded(sub, sk, sv, 120);
      out[k] = sub;
    } else {
      assignScalarBounded(out, k, v, 160);
    }
  }
  return out;
}

/** @param {unknown} value @param {readonly string[]} keys @returns {Record<string, any> | null | undefined} */
function sanitizeShallowObject(value, keys) {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of keys) {
    if (value[key] !== undefined) assignScalarBounded(out, key, value[key], 200);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Extract compact Bot summary (no heavy files/transcripts) for ephemeral gateway RAM catalog,
 * preserving avatar, preview/status, timestamps, session bindings, and model defaults.
 * @param {Record<string, any>} bot
 * @param {Record<string, unknown>} provenance
 */
function buildCatalogBotSummary(bot, provenance) {
  const botId = cleanStr(bot.id || bot.botId);
  /** @type {Record<string, any>} */
  const summary = {
    id: botId,
    botId,
    name: boundStr(typeof bot.name === 'string' ? bot.name : botId, 160),
    role: boundStr(bot.role, 120),
    status: boundStr(bot.status, 64),
    paused: Boolean(bot.paused),
    ...(bot.disconnected !== undefined ? { disconnected: Boolean(bot.disconnected) } : {}),
    homePath: boundStr(bot.homePath, 1024),
    hostKind: 'device-shared',
    ...provenance,
  };
  for (const key of BOT_SUMMARY_PASSTHROUGH_KEYS) {
    if (bot[key] !== undefined) assignScalarBounded(summary, key, bot[key], key === 'avatar' ? 512 : 256);
  }
  const description = boundStr(bot.description, 200);
  if (description !== undefined) summary.description = description;
  const purpose = boundStr(bot.purpose, 200);
  if (purpose !== undefined) summary.purpose = purpose;
  const activityLine = sanitizeActivityLine(bot.activityLine);
  if (activityLine !== undefined) summary.activityLine = activityLine;
  const usageLimit = sanitizeShallowObject(bot.usageLimit, USAGE_LIMIT_KEYS);
  if (usageLimit !== undefined) summary.usageLimit = usageLimit;
  const workers = sanitizeShallowObject(bot.workers, WORKER_COUNT_KEYS);
  if (workers !== undefined) summary.workers = workers;
  const kickoff = sanitizeShallowObject(bot.kickoff, KICKOFF_SUMMARY_KEYS);
  if (kickoff !== undefined) summary.kickoff = kickoff;
  return summary;
}

/**
 * Extract `{ bots, chatsByBot }` from a `bots.list` RPC response envelope.
 * @param {any} botsRes
 * @returns {{ bots: Array<Record<string, any>> | null, chatsByBot: Record<string, any> | null }}
 */
function extractBotsSnapshot(botsRes) {
  const val = isRecord(botsRes) && botsRes.ok === true ? /** @type {any} */ (botsRes.value) : null;
  if (Array.isArray(val)) return { bots: val, chatsByBot: null };
  if (isRecord(val)) {
    return {
      bots: Array.isArray(val.bots) ? val.bots : null,
      chatsByBot: isRecord(val.chatsByBot) ? val.chatsByBot : null,
    };
  }
  return { bots: null, chatsByBot: null };
}

/** @param {Map<string, Record<string, any>>} index @param {unknown} rawId @param {string} botId @param {string | undefined} cwd @param {string | undefined} parentSessionId */
function indexBotSession(index, rawId, botId, cwd, parentSessionId) {
  const sid = cleanStr(rawId);
  if (!sid) return;
  index.set(sid, {
    sessionId: sid,
    botId,
    ...(cwd ? { cwd } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
  });
}

/** @param {Map<string, Record<string, any>>} index @param {Record<string, any>} chat @param {string} botId @param {string | undefined} homePath */
function indexChatTreeRow(index, chat, botId, homePath) {
  const chatSid = cleanStr(chat.sessionId || chat.chatId) || undefined;
  indexBotSession(index, chat.sessionId, botId, homePath, undefined);
  indexBotSession(index, chat.chatId, botId, homePath, undefined);
  for (const listKey of ['running', 'finished', 'recent']) {
    const workers = Array.isArray(chat[listKey]) ? chat[listKey] : [];
    for (const worker of workers) {
      if (!isRecord(worker)) continue;
      const workerCwd = cleanStr(worker.worktreePath || worker.repoRoot) || homePath;
      indexBotSession(index, worker.sessionId, botId, workerCwd, chatSid);
    }
  }
}

/** @param {unknown} tree @returns {Array<Record<string, any>>} */
function extractChatRows(tree) {
  if (isRecord(tree) && Array.isArray(tree.chats)) return tree.chats.filter(isRecord);
  return Array.isArray(tree) ? tree.filter(isRecord) : [];
}

/**
 * Rebuild the managed bot session index used for `resolveSessionContext` exclusion checks
 * without exposing managed bot sessions inside `share.catalog_sync.sessions`.
 * @param {Map<string, Record<string, any>>} botSessionsById
 * @param {Array<Record<string, any>>} bots
 * @param {Record<string, any> | null | undefined} chatsByBot
 */
function rebuildBotSessionsIndex(botSessionsById, bots, chatsByBot) {
  botSessionsById.clear();
  for (const bot of Array.isArray(bots) ? bots : []) {
    if (!isRecord(bot)) continue;
    const botId = cleanStr(bot.id || bot.botId);
    if (!botId) continue;
    const homePath = cleanStr(bot.homePath) || undefined;
    indexBotSession(botSessionsById, bot.chatSessionId, botId, homePath, undefined);
    indexBotSession(botSessionsById, bot.homeSessionId, botId, homePath, undefined);
    indexBotSession(botSessionsById, bot.activeRawSessionId, botId, homePath, undefined);
    indexBotSession(botSessionsById, isRecord(bot.kickoff) ? bot.kickoff.sessionId : undefined, botId, homePath, undefined);
    const tree = isRecord(chatsByBot) ? chatsByBot[botId] : null;
    for (const chat of extractChatRows(tree)) {
      indexChatTreeRow(botSessionsById, chat, botId, homePath);
    }
  }
}

module.exports = {
  buildCatalogBotSummary,
  extractBotsSnapshot,
  rebuildBotSessionsIndex,
};
