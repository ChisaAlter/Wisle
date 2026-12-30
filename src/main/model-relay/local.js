'use strict';

const { isIPv4 } = require('node:net');
const { readLocalModelNamespacesFromDisk, createCredentialRefResolver } = require('../cloud-v2/model-sync/local-model-extractor');

/** @param {string} base */
function isLoopbackBase(base) {
  if (typeof base !== 'string' || !URL.canParse(base)) return false;
  const host = new URL(base).hostname;
  return host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'));
}

/** @param {string} base */
function endpoint(base) {
  if (!URL.canParse(base)) return null;
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  if (!isLoopbackBase(base)) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  return url.href;
}

/** @param {Record<string,any>} profile */
function supportsChat(profile) {
  return profile && profile.enabled !== false && (!profile.api || profile.api === 'openai-completions') &&
    Array.isArray(profile.models) && typeof profile.baseURL === 'string';
}

/**
 * @param {string} providerKind
 * @param {unknown} model
 * @param {string} sourceDeviceId
 */
function modelEntry(providerKind, model, sourceDeviceId) {
  const modelId = typeof model === 'string' ? model : /** @type {any} */ (model)?.id;
  if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 256 ||
      (typeof model === 'object' && model !== null && /** @type {Record<string, any>} */ (model).enabled === false)) return null;
  const relayKey = `${sourceDeviceId}:${providerKind}:${modelId}`;
  const label = typeof model === 'object' && model !== null && typeof /** @type {Record<string, any>} */ (model).name === 'string' && /** @type {Record<string, any>} */ (model).name.trim() || modelId;
  return { relayKey, label, modelId, sourceDeviceId, providerKind, capabilities: { stream: true } };
}

/** @param {string} home @param {string} sourceDeviceId @param {(base:string)=>boolean} [isLocal] */
function discover(home, sourceDeviceId, isLocal = isLoopbackBase) {
  const { piAiProviders, deepseek } = readLocalModelNamespacesFromDisk(home);
  const keyFor = createCredentialRefResolver(home);
  /** @type {Map<string,{entry:Record<string,any>,url:string,key:string|null}>} */
  const result = new Map();
  if (deepseek) piAiProviders['deepseek-official'] = deepseek;
  for (const [providerKind, raw] of Object.entries(piAiProviders)) {
    const profile = /** @type {Record<string,any>} */ (raw);
    if (!/^(?!wisle-relay-)[\w.-]{1,128}$/.test(providerKind) || !supportsChat(profile) || !isLocal(profile.baseURL)) continue;
    const url = endpoint(profile.baseURL);
    const ref = profile.apiKeyEnv ?? (profile === deepseek ? 'DEEPSEEK_API_KEY' : null);
    const key = ref ? keyFor(ref) : null;
    if (!url || (ref && !key)) continue;
    for (const model of profile.models) {
      const entry = modelEntry(providerKind, model, sourceDeviceId);
      if (entry) result.set(entry.relayKey, { entry, url, key });
    }
  }
  return result;
}

const allowed = new Set([
  'messages', 'stream', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop', 'tools',
  'tool_choice', 'parallel_tool_calls', 'response_format', 'stream_options', 'reasoning_effort',
  'frequency_penalty', 'presence_penalty', 'seed', 'user',
]);

/** @param {Record<string,unknown>} payload @param {string} model */
function chatBody(payload, model) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.messages)) {
    throw new Error('Invalid chat request');
  }
  return { ...Object.fromEntries(Object.entries(payload).filter(([k]) => allowed.has(k))), model };
}

/** @param {string} data */
function parseEvent(data) {
  const trimmed = data.trim();
  return !trimmed || trimmed === '[DONE]' ? null : trimmed;
}

/**
 * @param {{url:string,key:string|null,entry:Record<string,any>}} local
 * @param {Record<string,unknown>} payload
 * @param {AbortSignal} signal
 * @param {(chunk:object,done:boolean)=>void} emit
 */
async function infer(local, payload, signal, emit) {
  const response = await fetch(local.url, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', ...(local.key ? { Authorization: `Bearer ${local.key}` } : {}) },
    body: JSON.stringify(chatBody(payload, local.entry.modelId)),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Provider unavailable');
  }
  let emitted = 0;
  /** @param {string} text @param {boolean} done */
  function send(text, done = false) {
    const chunk = JSON.parse(text);
    if (!chunk || !Array.isArray(chunk.choices) || chunk.error) throw new Error('Invalid completion');
    if (local.key && local.key.length >= 8 && text.includes(local.key)) throw new Error('Unsafe completion');
    const { id, object, created, choices, usage, system_fingerprint } = chunk;
    const delta = { id, object, created, model: local.entry.modelId, choices, usage, ...(system_fingerprint ? { system_fingerprint } : {}) };
    emitted += 1;
    emit(delta, done);
  }
  if (!payload.stream) return send(await response.text(), true);
  let buffer = '';
  const decoder = new TextDecoder();
  const drain = () => {
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() || '';
    if (buffer.length > 4 * 1024 * 1024) throw new Error('Event too large');
    for (const event of events) {
      const data = parseEvent(event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'));
      if (data) send(data);
    }
  };
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    drain();
  }
  buffer += decoder.decode();
  drain();
  const tail = parseEvent(buffer);
  if (tail) send(tail);
  if (emitted === 0) throw new Error('Empty stream');
}

module.exports = { discover, infer, chatBody, isLoopbackBase };
