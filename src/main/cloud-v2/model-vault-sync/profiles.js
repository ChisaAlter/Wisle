'use strict';

const { createHash } = require('node:crypto');
const { lookup } = require('node:dns/promises');
const { resolvePinnedAddress } = require('../security/ssrf-guard');
const { classifyPortableBaseUrl, extractLocalPortableModels } = require('../model-sync/local-model-extractor');

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

/** @param {unknown} baseUrl */
function isLocalOnlyProvider(baseUrl) {
  return !classifyPortableBaseUrl(baseUrl).ok;
}

/** @param {string} baseUrl */
async function isPublicEndpoint(baseUrl) {
  if (!baseUrl || isLocalOnlyProvider(baseUrl)) return false;
  const url = new URL(baseUrl);
  if (url.search || url.hash) return false;
  try {
    await resolvePinnedAddress(url.hostname, {}, lookup, { isHttps: true });
    return true;
  } catch {
    return false;
  }
}

/** @param {unknown} value @param {string} fallback */
function shortLabel(value, fallback) {
  const text = typeof value === 'string' ? value.trim().slice(0, 512) : '';
  return text || fallback;
}

/** @param {string} format */
function protocol(format) {
  if (format === 'openai') return 'openai-completions';
  if (format === 'anthropic') return 'anthropic-messages';
  return ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(format)
    ? format : null;
}

/** @param {any} row @param {string} ref */
function nativeProfile(row, ref) {
  const api = protocol(row.apiFormat);
  if (!api || !row.models.length || !row.enabled || !row.hasCredential) return null;
  return {
    apiKeyEnv: ref, displayName: row.label, api, baseURL: row.baseUrl,
    models: row.models.map((/** @type {any} */ model) => ({
      id: model.id, name: model.label || model.id,
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    })),
  };
}

/** @param {string} dshHome @param {any[]} namespaces */
function localSources(dshHome, namespaces) {
  const pi = namespaces.find(ns => ns.ns === 'llm-pi-ai');
  const deepseek = namespaces.find(ns => ns.ns === 'llm-deepseek');
  const { payload } = extractLocalPortableModels({ dshHome, overrideNamespaces: {
    piAiProviders: pi?.user?.providers ?? {}, deepseek: deepseek?.user ?? null, defaultModel: null,
  } });
  const providers = Object.entries(payload.piAiProviders);
  if (deepseek?.user?.apiKeyEnv && payload.deepseek) {
    providers.push(['deepseek-official', {
      ...payload.deepseek, displayName: 'DeepSeek API', api: 'anthropic-messages',
      baseURL: payload.deepseek.baseURL || 'https://api.deepseek.com/anthropic',
      models: payload.deepseek.models ?? deepseek.value.models,
    }]);
  }
  return providers.flatMap(([key, profile]) => {
    if (key.startsWith('wisle-vault-') || typeof profile.baseURL !== 'string' || !Array.isArray(profile.models)) return [];
    const apiFormat = protocol(String(profile.api || 'openai-completions'));
    const models = profile.models.flatMap(model => {
      const id = typeof model === 'string' ? model : model?.id;
      if (typeof id !== 'string' || !id) return [];
      return [{ id: id.slice(0, 512), label: shortLabel(model.name, id.slice(0, 512)), ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}) }];
    });
    if (!apiFormat || !models.length) return [];
    return [{ key, value: {
      label: shortLabel(profile.displayName, key.slice(0, 512)), baseUrl: profile.baseURL, apiFormat, models,
      apiKey: payload.credentials[String(profile.apiKeyEnv)], enabled: true,
    } }];
  });
}

module.exports = { digest, isLocalOnlyProvider, isPublicEndpoint, localSources, nativeProfile };
