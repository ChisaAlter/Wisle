import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConversationStateStore } from '../shared/conversation-state-store.mjs';
import { bindingValue, normalizeBindings } from '../shared/session-binding.mjs';

const EMPTY_STATE = Object.freeze({
  version: 1,
  sessions: {},
  bindings: {},
  seenMessageIds: [],
  cursor: null,
  mutedThreads: {},
});

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function slackThreadKey(channelId, threadTs) {
  if (channelId && typeof channelId === 'object') {
    return slackThreadKey(channelId.channelId ?? channelId.channel, channelId.threadTs ?? channelId.thread_ts);
  }
  let channel = cleanString(channelId);
  let thread = cleanString(threadTs);
  if (channel && !thread && channel.includes(':')) {
    const idx = channel.indexOf(':');
    thread = cleanString(channel.slice(idx + 1));
    channel = cleanString(channel.slice(0, idx));
  }
  if (!channel || !thread) return null;
  return `${channel}:${thread}`;
}

function parseThreadParts(channelId, threadTs) {
  const key = slackThreadKey(channelId, threadTs);
  if (!key) return null;
  const idx = key.indexOf(':');
  return {
    key,
    channelId: key.slice(0, idx),
    threadTs: key.slice(idx + 1),
  };
}

function normalizeMutedThreads(value) {
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [rawKey, entry] of Object.entries(value)) {
    const parts = parseThreadParts(
      entry?.channelId ?? rawKey,
      entry?.threadTs ?? null,
    );
    if (!parts) continue;
    result[parts.key] = {
      channelId: parts.channelId,
      threadTs: parts.threadTs,
      mutedAt: Number.isFinite(entry?.mutedAt) ? Number(entry.mutedAt) : Date.now(),
      reason: cleanString(entry?.reason) ?? 'leave_thread',
    };
  }
  return result;
}

function normalizeState(value) {
  if (!value || typeof value !== 'object') return structuredClone(EMPTY_STATE);
  const sessions = {};
  if (value.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions)) {
    for (const [key, sessionId] of Object.entries(value.sessions)) {
      if (typeof key === 'string' && key && typeof sessionId === 'string' && sessionId) {
        sessions[key] = sessionId;
      }
    }
  }
  return {
    version: 1,
    sessions,
    bindings: normalizeBindings(value.bindings, sessions),
    seenMessageIds: Array.isArray(value.seenMessageIds)
      ? value.seenMessageIds.filter((id) => typeof id === 'string' && id).slice(-1_000)
      : [],
    cursor: Number.isSafeInteger(value.cursor) && value.cursor >= 0 ? value.cursor : null,
    mutedThreads: normalizeMutedThreads(value.mutedThreads),
  };
}

export class SlackStateStore extends ConversationStateStore {
  #path;
  #state = structuredClone(EMPTY_STATE);
  #writeQueue = Promise.resolve();

  constructor(path) {
    super(path);
    this.#path = path;
  }

  async load() {
    try {
      this.#state = normalizeState(JSON.parse(await readFile(this.#path, 'utf8')));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.#state = structuredClone(EMPTY_STATE);
      await this.#persist();
    }
    return this;
  }

  sessionFor(key) {
    return this.#state.sessions[key] ?? null;
  }

  bindingFor(key) {
    return this.#state.bindings?.[key] ?? null;
  }

  async setSession(key, sessionId, options) {
    this.#state.sessions[key] = sessionId;
    this.#state.bindings ??= {};
    this.#state.bindings[key] = bindingValue(sessionId, options);
    await this.#persist();
  }

  async clearSession(key) {
    delete this.#state.sessions[key];
    if (this.#state.bindings) delete this.#state.bindings[key];
    await this.#persist();
  }

  async clearSessions() {
    this.#state.sessions = {};
    this.#state.bindings = {};
    await this.#persist();
  }

  hasSeen(messageId) {
    return this.#state.seenMessageIds.includes(messageId);
  }

  async markSeen(messageId) {
    if (this.hasSeen(messageId)) return;
    this.#state.seenMessageIds.push(messageId);
    if (this.#state.seenMessageIds.length > 1_000) {
      this.#state.seenMessageIds.splice(0, this.#state.seenMessageIds.length - 1_000);
    }
    await this.#persist();
  }

  cursor() {
    return this.#state.cursor;
  }

  async setCursor(cursor) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new TypeError('Invalid update cursor');
    this.#state.cursor = cursor;
    await this.#persist();
  }

  isThreadMuted(channelId, threadTs) {
    const key = slackThreadKey(channelId, threadTs);
    if (!key) return false;
    return Boolean(this.#state.mutedThreads?.[key]);
  }

  async muteThread(channelId, threadTs, meta = {}) {
    const options = channelId && typeof channelId === 'object' ? channelId : meta;
    const parts = parseThreadParts(
      channelId && typeof channelId === 'object' ? (channelId.channelId ?? channelId.channel) : channelId,
      channelId && typeof channelId === 'object' ? (channelId.threadTs ?? channelId.thread_ts) : threadTs,
    );
    if (!parts) return null;
    this.#state.mutedThreads ??= {};
    const entry = {
      channelId: parts.channelId,
      threadTs: parts.threadTs,
      mutedAt: Number.isFinite(options?.mutedAt) ? Number(options.mutedAt) : Date.now(),
      reason: cleanString(options?.reason) ?? 'leave_thread',
    };
    this.#state.mutedThreads[parts.key] = entry;
    await this.#persist();
    return { key: parts.key, ...entry };
  }

  async unmuteThread(channelId, threadTs) {
    const key = slackThreadKey(channelId, threadTs);
    if (!key || !this.#state.mutedThreads?.[key]) return false;
    delete this.#state.mutedThreads[key];
    await this.#persist();
    return true;
  }

  listMutedThreads() {
    return Object.entries(this.#state.mutedThreads ?? {}).map(([key, entry]) => ({
      key,
      ...structuredClone(entry),
    }));
  }

  snapshot() {
    return structuredClone(this.#state);
  }

  async remove() {
    try {
      await unlink(this.#path);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    this.#state = structuredClone(EMPTY_STATE);
  }

  async #persist() {
    const snapshot = `${JSON.stringify(this.#state, null, 2)}\n`;
    const operation = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.#path);
    });
    this.#writeQueue = operation.then(() => undefined, () => undefined);
    await operation;
  }
}
