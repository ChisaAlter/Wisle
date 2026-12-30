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

/** @param {string} record @returns {{done:boolean,data:string|null}} */
function decodeEvent(record) {
  const data = record.split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n')
    .trim();
  if (!data) return { done: false, data: null };
  return data === '[DONE]' ? { done: true, data: null } : { done: false, data };
}

/**
 * @param {{entry:Record<string,any>,key:string|null}} local
 * @param {(chunk:object,done:boolean)=>void} emit
 */
function createEmitter(local, emit) {
  let emitted = 0;
  return {
    count: () => emitted,
    /** @param {string} text @param {boolean} done */
    send(text, done = false) {
      const chunk = JSON.parse(text);
      if (!chunk || !Array.isArray(chunk.choices) || chunk.error) throw new Error('Invalid completion');
      if (local.key && local.key.length >= 8 && text.includes(local.key)) throw new Error('Unsafe completion');
      emitted += 1;
      emit({ ...chunk, model: local.entry.modelId }, done);
    },
  };
}

/**
 * @param {ReadableStream<Uint8Array>} body
 * @param {ReturnType<typeof createEmitter>} out
 */
async function readStream(body, out) {
  let finished = false;
  let buffer = '';
  const decoder = new TextDecoder();
  const drain = () => {
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() || '';
    if (buffer.length > 4 * 1024 * 1024) throw new Error('Event too large');
    for (const record of events) {
      const event = decodeEvent(record);
      if (event.done) { finished = true; return; }
      if (event.data) out.send(event.data);
    }
  };
  const reader = body.getReader();
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drain();
    }
    if (!finished) {
      buffer += decoder.decode();
      drain();
      const tail = !finished && decodeEvent(buffer);
      if (tail && tail.data) out.send(tail.data);
    }
  } finally {
    try { await reader.cancel(); } catch { /* stream already completed or cancelled */ }
    reader.releaseLock();
  }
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
  const out = createEmitter(local, emit);
  if (!payload.stream) {
    out.send(await response.text(), true);
    return;
  }
  await readStream(response.body, out);
  if (out.count() === 0) throw new Error('Empty stream');
}

module.exports = { discover, infer, chatBody, isLoopbackBase };
