'use strict';

// Only native session references in the bot protocol change namespace.
// Bot ids, logical chat ids, message bodies, files and model output stay intact.
const SESSION_KEYS = [
  'sessionId', 'chatSessionId', 'homeSessionId', 'parentSessionId', 'childSessionId',
  'sourceSessionId', 'targetSessionId', 'workerSessionId', 'activeRawSessionId',
  'originSessionId', 'askedInConversation',
];
const CHILDREN = [
  'bot', 'bots', 'tree', 'chats', 'chat', 'links', 'workers', 'running', 'stopped', 'items', 'item',
  'finished', 'recent', 'rows', 'group', 'groups', 'members', 'threads', 'closed', 'messages', 'turns',
  'kickoff', 'crew', 'adoption', 'adoptions', 'inProgress', 'completed', 'anchor', 'card',
];
const SESSION_MAP_KEYS = ['memberSessionIds', 'formerSessionIds'];
// Group metadata stored inside `memberSessionIds` holds a bot id, never a session id.
const GROUP_SESSION_META_KEYS = new Set(['__replyModeCoordinatorBotId__']);

/**
 * @param {any} value
 * @param {(id: string) => string} mapId
 * @returns {any}
 */
function mapSessionList(value, mapId) {
  if (typeof value === 'string') return value ? mapId(value) : value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' && item ? mapId(item) : item));
  return value;
}

/**
 * Map `memberSessionIds` / `formerSessionIds` arrays or record maps (`botId` / `botId:threadId` -> id | id[]).
 * @param {any} value
 * @param {(id: string) => string} mapId
 * @returns {any}
 */
function mapSessionCollection(value, mapId) {
  if (Array.isArray(value)) return mapSessionList(value, mapId);
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = GROUP_SESSION_META_KEYS.has(key) ? entry : mapSessionList(entry, mapId);
  }
  return out;
}

/**
 * Map `workspaceChats` whether represented as a string/array record map or nested chat entries.
 * In request direction (`recurse` omitted), only string values and string arrays are mapped.
 * @param {any} value
 * @param {(id: string) => string} mapId
 * @param {((row: any) => any) | null} [recurse]
 * @returns {any}
 */
function mapWorkspaceChats(value, mapId, recurse = null) {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === 'string') return item ? mapId(item) : item;
      return recurse && item && typeof item === 'object' ? recurse(item) : item;
    });
  }
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry ? mapId(entry) : entry;
    else if (Array.isArray(entry)) out[key] = mapWorkspaceChats(entry, mapId, recurse);
    else if (recurse && entry && typeof entry === 'object') out[key] = recurse(entry);
    else out[key] = entry;
  }
  return out;
}

/**
 * @param {any} value
 * @param {Record<string, any>} out
 * @param {(native: string) => string} bind
 * @param {number} depth
 */
function projectSessionRefs(value, out, bind, depth) {
  for (const field of SESSION_KEYS) {
    const id = value[field];
    if (typeof id === 'string' && id) out[field] = bind(id);
  }
  for (const field of SESSION_MAP_KEYS) {
    if (value[field] !== undefined) out[field] = mapSessionCollection(value[field], bind);
  }
  if (Array.isArray(value.openTabSessionIds)) {
    out.openTabSessionIds = mapSessionList(value.openTabSessionIds, bind);
  }
  if (value.workspaceChats && typeof value.workspaceChats === 'object') {
    out.workspaceChats = mapWorkspaceChats(value.workspaceChats, bind, (row) => project(row, bind, depth + 1));
  }
  // Older chat rows also use the raw session as their logical id.
  if (out.sessionId && value.sessionId === value.chatId) {
    out.chatId = out.sessionId;
    if (value.id === value.sessionId) out.id = out.sessionId;
  }
}

/**
 * @param {any} value
 * @param {(native: string) => string} bind
 * @param {number} [depth]
 * @returns {any}
 */
function project(value, bind, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(row => project(row, bind, depth + 1));
  const out = { ...value };
  projectSessionRefs(value, out, bind, depth);
  for (const field of CHILDREN) {
    if (value[field] && typeof value[field] === 'object') out[field] = project(value[field], bind, depth + 1);
  }
  if (value.chatsByBot && typeof value.chatsByBot === 'object') {
    out.chatsByBot = Object.fromEntries(Object.entries(value.chatsByBot)
      .map(([key, tree]) => [key, project(tree, bind, depth + 1)]));
  }
  return out;
}

/** @param {any} response @param {(native: string) => string} bind */
function botReply(response, bind) {
  if (!response || typeof response !== 'object' || response.ok === false) return response;
  if ('result' in response) return { ...response, result: project(response.result, bind) };
  return project(response, bind);
}

/**
 * @param {Record<string,unknown>} input
 * @param {(id: string, logical: boolean) => string} resolve
 */
function botRequest(input, resolve) {
  const params = { ...input };
  const resolveNative = (/** @type {string} */ id) => resolve(id, false);
  for (const name of [...SESSION_KEYS, 'chatId', 'toChatId', 'fromChatId']) {
    const id = params[name];
    if (typeof id === 'string' && id) params[name] = resolve(id, !SESSION_KEYS.includes(name));
  }
  for (const name of SESSION_MAP_KEYS) {
    if (params[name] !== undefined) params[name] = mapSessionCollection(params[name], resolveNative);
  }
  if (Array.isArray(params.openTabSessionIds)) {
    params.openTabSessionIds = mapSessionList(params.openTabSessionIds, resolveNative);
  }
  if (params.workspaceChats && typeof params.workspaceChats === 'object') {
    params.workspaceChats = mapWorkspaceChats(params.workspaceChats, resolveNative);
  }
  return params;
}

module.exports = { botReply, botRequest };
