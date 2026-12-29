'use strict';

// Only native session references in the bot protocol change namespace.
// Bot ids, logical chat ids, message bodies, files and model output stay intact.
const SESSION_KEYS = [
  'sessionId', 'chatSessionId', 'homeSessionId', 'parentSessionId', 'childSessionId',
  'sourceSessionId', 'targetSessionId', 'workerSessionId', 'activeRawSessionId',
];
const CHILDREN = ['bot', 'bots', 'tree', 'chats', 'chat', 'links', 'workers', 'running', 'stopped', 'items', 'item'];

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
  for (const field of SESSION_KEYS) {
    const id = value[field];
    if (typeof id === 'string' && id) out[field] = bind(id);
  }
  // Older chat rows also use the raw session as their logical id.
  if (out.sessionId && value.sessionId === value.chatId) {
    out.chatId = out.sessionId;
    if (value.id === value.sessionId) out.id = out.sessionId;
  }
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
  for (const name of [...SESSION_KEYS, 'chatId', 'toChatId', 'fromChatId']) {
    const id = params[name];
    if (typeof id === 'string' && id) params[name] = resolve(id, !SESSION_KEYS.includes(name));
  }
  return params;
}

module.exports = { botReply, botRequest };
