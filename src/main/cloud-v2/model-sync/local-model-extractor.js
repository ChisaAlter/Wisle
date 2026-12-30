'use strict';

/**
 * Local model configuration extractor, strict SSRF/loopback/OAuth filter,
 * and fail-closed wire payload validator for Model Sync.
 *
 * Security invariants:
 * - Reads ONLY whitelisted model namespaces (`llm-deepseek`, `llm-pi-ai`,
 *   `agent-default-model`) and ONLY explicitly referenced `apiKeyEnv` entries
 *   from `$DSH_HOME/.credentials.yaml` (`refs` map only, POSIX `0600` check,
 *   symlink refusal) with fallback to launch env / `$DSH_HOME/.env`.
 * - NEVER reads or exports `records` (OAuth/session grants), `llm-deepseek-account`,
 *   or any non-model settings (MCP, web search, themes, shortcuts).
 * - Strictly rejects `http:` cleartext URLs, embedded URL credentials, `localhost`,
 *   `*.local`, `*.internal`, loopback (`127.0.0.0/8`, `::1`), RFC1918 private IPs,
 *   link-local/IMDS (`169.254/16`, `fe80::/10`), ULA (`fc00::/7`), CGNAT, and
 *   reserved/multicast IP ranges.
 * - Rejects YAML tags, aliases, anchors, and `__jsExpr` (plain JSON data only).
 * - Strips auth-bearing custom headers (`authorization`, `x-api-key`, `cookie`,
 *   `proxy-authorization`) from `llm-pi-ai` provider profiles.
 */

const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const YAML = require('yaml');
const { z } = require('zod');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { ensureVersionedCredentialsLayout } = require('../../../shared/dsh-settings-yaml');
const { classifyIpAddress, isLoopbackHostname } = require('../security/ssrf-guard');

const CRED_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ROUTE_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_PROVIDERS = 32;
const MAX_MODELS_PER_PROVIDER = 128;
const MAX_SECRET_LENGTH = 8192;
const GROUP_OTHER_BITS = 0o077;

const ALLOWED_CUSTOM_HEADER_KEYS = Object.freeze(new Set([
  'http-referer',
  'x-title',
  'user-agent',
  'accept',
  'accept-language',
  'anthropic-version',
  'anthropic-beta',
  'openai-beta',
]));
const SAFE_HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const MAX_HEADER_VALUE_LENGTH = 512;
const LOCAL_DOMAIN_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain'];

const ALLOWED_PI_AI_PROFILE_KEYS = new Set([
  'apiKeyEnv', 'displayName', 'api', 'baseURL', 'models', 'modelOverrides', 'compat',
  'defaultContextWindow', 'defaultMaxTokens', 'defaultInput', 'headers', 'reasoning',
  'thinkingBudgets', 'cacheRetention', 'transport', 'timeoutMs', 'websocketConnectTimeoutMs',
  'streamIdleTimeoutMs', 'maxRequestImageBytes', 'maxRequestImages', 'imageOffloadCountQuantum',
  'requestImageBudgetCount', 'requestImagePixelBudget', 'requestImageMaxDimension',
  'requestImageMaxBytes', 'retryPolicy',
]);

const ALLOWED_DEEPSEEK_KEYS = new Set([
  'apiKeyEnv', 'baseURL', 'models', 'maxTokens', 'defaultContextWindow', 'streamIdleTimeoutMs',
]);

/**
 * Validate whether a provider `baseURL` is safe and reachable from remote cloud/peer hosts.
 * Omitted `baseURL` is allowed (built-in provider catalog HTTPS endpoint).
 * @param {unknown} rawUrl
 * @returns {{ ok: true, normalized?: string } | { ok: false, reason: 'LOCAL_ENDPOINT' | 'UNSUPPORTED' }}
 */
function classifyPortableBaseUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') return { ok: true };
  if (typeof rawUrl !== 'string') return { ok: false, reason: 'UNSUPPORTED' };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: true };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'UNSUPPORTED' };
  }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'LOCAL_ENDPOINT' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'UNSUPPORTED' };
  const host = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!host || isLoopbackHostname(host)) return { ok: false, reason: 'LOCAL_ENDPOINT' };
  if (LOCAL_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: 'LOCAL_ENDPOINT' };
  }
  const ipClass = classifyIpAddress(host);
  if (ipClass && ipClass.category !== 'public') return { ok: false, reason: 'LOCAL_ENDPOINT' };
  // Reject bare single-label hostnames (e.g. `http(s)://ollama:11434`, `host.docker.internal` handled above)
  if (!ipClass && !host.includes('.')) return { ok: false, reason: 'LOCAL_ENDPOINT' };
  return { ok: true, normalized: trimmed };
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-clone plain JSON-compatible data, rejecting functions, Symbols, non-finite numbers,
 * cycles, `__proto__` / `constructor` / `prototype` keys, and `__jsExpr`.
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {{ ok: true, value: unknown } | { ok: false }}
 */
function cloneSafeJson(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return { ok: true, value };
  if (typeof value === 'number') return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  if (Array.isArray(value)) {
    if (seen.has(value)) return { ok: false };
    seen.add(value);
    const out = [];
    for (const item of value) {
      const cloned = cloneSafeJson(item, seen);
      if (!cloned.ok) return { ok: false };
      out.push(cloned.value);
    }
    seen.delete(value);
    return { ok: true, value: out };
  }
  if (!isPlainObject(value)) return { ok: false };
  if (seen.has(value)) return { ok: false };
  seen.add(value);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === '__jsExpr') {
      return { ok: false };
    }
    const cloned = cloneSafeJson(v, seen);
    if (!cloned.ok) return { ok: false };
    out[k] = cloned.value;
  }
  seen.delete(value);
  return { ok: true, value: out };
}

/** @param {unknown} headers */
function sanitizeCustomHeaders(headers) {
  if (!isPlainObject(headers)) return undefined;
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== 'string' || v.length === 0 || v.length > MAX_HEADER_VALUE_LENGTH || /[\r\n\0]/.test(v)) continue;
    const trimmedKey = k.trim();
    if (!SAFE_HEADER_NAME_RE.test(trimmedKey)) continue;
    if (!ALLOWED_CUSTOM_HEADER_KEYS.has(trimmedKey.toLowerCase())) continue;
    out[trimmedKey] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** @param {Record<string, unknown>} raw @param {Set<string>} allowedKeys */
function pickWhitelistedProfile(raw, allowedKeys) {
  /** @type {Record<string, unknown>} */
  const filtered = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!allowedKeys.has(k) || v === undefined) continue;
    if (k === 'headers') {
      const clean = sanitizeCustomHeaders(v);
      if (clean) filtered.headers = clean;
      continue;
    }
    const cloned = cloneSafeJson(v);
    if (!cloned.ok) return null;
    filtered[k] = cloned.value;
  }
  return filtered;
}

/** @param {string} filePath @param {boolean} requireOwnerOnly */
function readSafeFileUtf8(filePath, requireOwnerOnly) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (errorCodeOf(err) === 'ENOENT') return null;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCloudError('UNSAFE_CONFIG_FILE', 'Refusing to read symlinked config or credentials file');
  }
  if (requireOwnerOnly && process.platform !== 'win32' && (stat.mode & GROUP_OTHER_BITS) !== 0) {
    throw createCloudError('UNSAFE_CREDENTIALS_PERMISSIONS', 'Credentials file must be owner-readable only (0600)');
  }
  return fs.readFileSync(filePath, 'utf8');
}

/**
 * Parse `.env` key=value fallback lines (without ever logging values).
 * @param {string | null} raw
 * @returns {Map<string, string>}
 */
function parseDotEnvMap(raw) {
  /** @type {Map<string, string>} */
  const out = new Map();
  if (!raw) return out;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!CRED_REF_RE.test(key)) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.length > 0 && val.length <= MAX_SECRET_LENGTH) out.set(key, val);
  }
  return out;
}

/**
 * Read whitelisted `refs` ONLY from `$DSH_HOME/.credentials.yaml` (never `records`),
 * layered over `env` and `$DSH_HOME/.env` matching `dsh-credentials-local` precedence.
 * @param {string} dshHome
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {(ref: string) => string | null}
 */
function createCredentialRefResolver(dshHome, env = process.env) {
  /** @type {Map<string, string>} */
  const fileRefs = new Map();
  const credPath = path.join(dshHome, '.credentials.yaml');
  const rawCred = readSafeFileUtf8(credPath, true);
  if (rawCred && rawCred.trim()) {
    try {
      const normalized = ensureVersionedCredentialsLayout(rawCred).text;
      const doc = YAML.parseDocument(normalized, { uniqueKeys: true, prettyErrors: false });
      const refsNode = doc.errors.length === 0 ? doc.get('refs', true) : null;
      if (YAML.isMap(refsNode)) {
        for (const item of refsNode.items) {
          const key = YAML.isScalar(item.key) ? String(item.key.value ?? '') : '';
          const valNode = item.value;
          if (!CRED_REF_RE.test(key)) continue;
          if (YAML.isScalar(valNode) && !valNode.tag && !valNode.anchor
              && typeof valNode.value === 'string' && valNode.value.length > 0
              && valNode.value.length <= MAX_SECRET_LENGTH) {
            fileRefs.set(key, valNode.value);
          }
        }
      }
    } catch {
      // Never propagate YAML parser text which could quote a secret line.
    }
  }
  const dotEnv = parseDotEnvMap(readSafeFileUtf8(path.join(dshHome, '.env'), false));
  return (ref) => {
    if (!CRED_REF_RE.test(ref)) return null;
    if (fileRefs.has(ref)) return fileRefs.get(ref) ?? null;
    const fromEnv = env?.[ref];
    if (typeof fromEnv === 'string' && fromEnv.length > 0 && fromEnv.length <= MAX_SECRET_LENGTH) return fromEnv;
    return dotEnv.get(ref) ?? null;
  };
}

/**
 * Verify a YAML node tree contains no aliases, anchors, custom tags, or `__jsExpr`.
 * @param {unknown} node
 */
function isPlainYamlMap(node) {
  if (!YAML.isMap(node)) return false;
  let valid = true;
  YAML.visit(node, (_key, n) => {
    if (YAML.isAlias(n) || (YAML.isNode(n) && (n.tag || n.anchor))
        || (YAML.isMap(n) && n.has('__jsExpr'))) {
      valid = false;
      return YAML.visit.BREAK;
    }
    return undefined;
  });
  return valid;
}

/**
 * Read local model namespaces (`llm-deepseek`, `llm-pi-ai`, `agent-default-model`)
 * from `$DSH_HOME/profiles/web/cordis.patch.yml` (fallback: legacy `settings.yaml`).
 * @param {string} dshHome
 */
function readLocalModelNamespacesFromDisk(dshHome) {
  /** @type {{ deepseek: Record<string, unknown> | null, piAiProviders: Record<string, unknown>, defaultModel: Record<string, unknown> | null }} */
  const out = { deepseek: null, piAiProviders: {}, defaultModel: null };
  const patchText = readSafeFileUtf8(path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), false);
  const legacyText = readSafeFileUtf8(path.join(dshHome, 'settings.yaml'), false);

  /** @param {string} id @param {unknown} rawMap */
  const acceptSection = (id, rawMap) => {
    if (!isPlainYamlMap(rawMap)) return;
    const js = /** @type {import('yaml').YAMLMap} */ (rawMap).toJSON();
    if (!isPlainObject(js)) return;
    if (id === 'llm-deepseek' && !out.deepseek) out.deepseek = js;
    if (id === 'llm-pi-ai' && isPlainObject(js.providers) && Object.keys(out.piAiProviders).length === 0) {
      out.piAiProviders = /** @type {Record<string, unknown>} */ (js.providers);
    }
    if (id === 'agent-default-model' && !out.defaultModel) out.defaultModel = js;
  };

  if (patchText && patchText.trim()) {
    try {
      const doc = YAML.parseDocument(patchText, {
        uniqueKeys: true,
        prettyErrors: false,
        customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (/** @type {string} */ v) => v }],
      });
      if (doc.errors.length === 0 && YAML.isSeq(doc.contents)) {
        for (let i = doc.contents.items.length - 1; i >= 0; i -= 1) {
          const row = doc.contents.items[i];
          if (!YAML.isMap(row) || row.has('insert')) continue;
          const id = row.get('id');
          if (typeof id === 'string' && row.has('config')) acceptSection(id, row.get('config', true));
        }
      }
    } catch { /* ignore malformed patch */ }
  }
  if (legacyText && legacyText.trim()) {
    try {
      const doc = YAML.parseDocument(legacyText, { uniqueKeys: true, prettyErrors: false });
      if (doc.errors.length === 0 && YAML.isMap(doc.contents)) {
        for (const id of ['llm-deepseek', 'llm-pi-ai', 'agent-default-model']) {
          if (doc.has(id)) acceptSection(id, doc.get(id, true));
        }
      }
    } catch { /* ignore malformed legacy settings */ }
  }
  return out;
}

/** @param {unknown} value */
function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {Record<string, unknown>} profile */
function summarizeModels(profile) {
  const models = Array.isArray(profile.models) ? profile.models : [];
  const names = [];
  let firstModel = '';
  for (const [i, model] of models.entries()) {
    // Limit the preview, but an ID beyond it can still supply the default.
    if (i >= MAX_MODELS_PER_PROVIDER && firstModel) break;
    const entry = isPlainObject(model) ? model : null;
    const id = trimmed(entry ? entry.id : model);
    firstModel ||= id;
    const label = trimmed(entry?.name) || id;
    if (i < MAX_MODELS_PER_PROVIDER && label) names.push(label);
  }
  return { firstModel, modelCount: names.length, modelNames: names.slice(0, 8) };
}

/** @param {unknown} ref */
function deepseekCredentialRef(ref) {
  return typeof ref === 'string' && CRED_REF_RE.test(ref) ? ref : 'DEEPSEEK_API_KEY';
}

/**
 * @param {Record<string, unknown> | null} dsRaw
 * @param {(ref: string) => string | null} resolveRef
 */
function extractDeepseekRoute(dsRaw, resolveRef) {
  const dsRef = deepseekCredentialRef(dsRaw?.apiKeyEnv);
  if (dsRef.startsWith('WISLE_VAULT_')) return null;
  const dsSecret = resolveRef(dsRef);
  if (!dsSecret) return null;
  const urlCheck = classifyPortableBaseUrl(dsRaw?.baseURL);
  if (!urlCheck.ok) return { skipped: { id: 'deepseek-official', name: 'DeepSeek API', reason: urlCheck.reason } };
  const clean = dsRaw ? pickWhitelistedProfile(dsRaw, ALLOWED_DEEPSEEK_KEYS) : {};
  if (!clean) return { skipped: { id: 'deepseek-official', name: 'DeepSeek API', reason: /** @type {const} */ ('UNSUPPORTED') } };
  clean.apiKeyEnv = dsRef;
  const { firstModel, ...summary } = summarizeModels(clean);
  return {
    deepseek: clean,
    cred: [dsRef, dsSecret],
    summary: { id: 'deepseek-official', name: 'DeepSeek API', ...summary },
    fallbackDefault: { provider: 'deepseek-official', model: firstModel || 'deepseek-chat' },
  };
}

/**
 * @param {string} routeKey
 * @param {unknown} rawProfile
 * @param {(ref: string) => string | null} resolveRef
 */
function extractOnePiAiRoute(routeKey, rawProfile, resolveRef) {
  if (!ROUTE_KEY_RE.test(routeKey) || !isPlainObject(rawProfile)) {
    const safe = String(routeKey).slice(0, 64);
    return { skipped: { id: safe, name: safe, reason: /** @type {const} */ ('UNSUPPORTED') } };
  }
  const displayName = trimmed(rawProfile.displayName) || routeKey;
  if (routeKey === 'deepseek-account') return { skipped: { id: routeKey, name: displayName, reason: /** @type {const} */ ('OAUTH_ACCOUNT') } };
  const urlCheck = classifyPortableBaseUrl(rawProfile.baseURL);
  if (!urlCheck.ok) return { skipped: { id: routeKey, name: displayName, reason: urlCheck.reason } };
  const ref = trimmed(rawProfile.apiKeyEnv);
  if (ref.startsWith('WISLE_VAULT_')) return { skipped: { id: routeKey, name: displayName, reason: /** @type {const} */ ('UNSUPPORTED') } };
  if (!CRED_REF_RE.test(ref)) return { skipped: { id: routeKey, name: displayName, reason: /** @type {const} */ ('OAUTH_ACCOUNT') } };
  const secret = resolveRef(ref);
  if (!secret) return { skipped: { id: routeKey, name: displayName, reason: /** @type {const} */ ('MISSING_CREDENTIAL') } };
  const clean = pickWhitelistedProfile(rawProfile, ALLOWED_PI_AI_PROFILE_KEYS);
  if (!clean) return { skipped: { id: routeKey, name: displayName, reason: /** @type {const} */ ('UNSUPPORTED') } };
  const { firstModel, ...summary } = summarizeModels(clean);
  return {
    routeKey,
    profile: clean,
    cred: [ref, secret],
    summary: { id: routeKey, name: displayName, ...summary },
    fallbackDefault: firstModel ? { provider: routeKey, model: firstModel } : null,
  };
}

/**
 * @param {unknown} rawDefault
 * @param {Set<string>} portableIds
 * @param {{ provider: string, model: string } | null} fallbackDefault
 */
function resolvePortableDefaultModel(rawDefault, portableIds, fallbackDefault) {
  if (!isPlainObject(rawDefault) || typeof rawDefault.provider !== 'string' || !portableIds.has(rawDefault.provider)) {
    return fallbackDefault;
  }
  const model = trimmed(rawDefault.model);
  if (!model) return fallbackDefault;
  const reasoningEffort = trimmed(rawDefault.reasoningEffort);
  return { provider: rawDefault.provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

/**
 * Extract portable local model configurations + in-memory credentials (main-process only!)
 * and a strictly secret-free UI summary.
 * @param {object} options
 * @param {string} options.dshHome
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {{ deepseek?: Record<string, unknown> | null, piAiProviders?: Record<string, unknown>, defaultModel?: Record<string, unknown> | null }} [options.overrideNamespaces]
 */
function extractLocalPortableModels(options) {
  const resolveRef = createCredentialRefResolver(options.dshHome, options.env);
  const raw = options.overrideNamespaces ?? readLocalModelNamespacesFromDisk(options.dshHome);

  /** @type {Array<{ id: string, name: string, modelCount: number, modelNames: string[] }>} */
  const portableProviders = [];
  /** @type {Array<{ id: string, name: string, reason: 'LOCAL_ENDPOINT' | 'OAUTH_ACCOUNT' | 'MISSING_CREDENTIAL' | 'UNSUPPORTED' }>} */
  const skippedProviders = [];
  /** @type {Record<string, Record<string, unknown>>} */
  const piAiProviders = {};
  /** @type {Record<string, string>} */
  const credentials = {};
  /** @type {Record<string, unknown> | null} */
  let deepseek = null;
  /** @type {{ provider: string, model: string } | null} */
  let fallbackDefault = null;

  const dsOut = extractDeepseekRoute(isPlainObject(raw.deepseek) ? raw.deepseek : null, resolveRef);
  if (dsOut?.skipped) skippedProviders.push(dsOut.skipped);
  else if (dsOut?.deepseek) {
    deepseek = dsOut.deepseek;
    credentials[dsOut.cred[0]] = dsOut.cred[1];
    portableProviders.push(dsOut.summary);
    fallbackDefault = dsOut.fallbackDefault;
  }

  for (const [routeKey, rawProfile] of Object.entries(isPlainObject(raw.piAiProviders) ? raw.piAiProviders : {})) {
    if (portableProviders.length >= MAX_PROVIDERS) break;
    const item = extractOnePiAiRoute(routeKey, rawProfile, resolveRef);
    if (item.skipped) { skippedProviders.push(item.skipped); continue; }
    piAiProviders[item.routeKey] = item.profile;
    credentials[item.cred[0]] = item.cred[1];
    portableProviders.push(item.summary);
    if (!fallbackDefault && item.fallbackDefault) fallbackDefault = item.fallbackDefault;
  }

  const portableIds = new Set(portableProviders.map((p) => p.id));
  const defaultModel = resolvePortableDefaultModel(raw.defaultModel, portableIds, fallbackDefault);
  const totalModels = portableProviders.reduce((acc, p) => acc + p.modelCount, 0);
  return {
    hasPortableModels: portableProviders.length > 0,
    summary: {
      portableProviders,
      totalModels,
      defaultModelLabel: defaultModel ? `${defaultModel.provider}/${defaultModel.model}` : null,
      skippedProviders,
    },
    payload: { version: /** @type {const} */ (1), deepseek, piAiProviders, credentials, defaultModel },
  };
}

const IncomingPayloadSchema = z.object({
  version: z.literal(1),
  deepseek: z.record(z.string(), z.unknown()).nullable().optional(),
  piAiProviders: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  credentials: z.record(z.string(), z.string().min(1).max(MAX_SECRET_LENGTH)),
  defaultModel: z.object({
    provider: z.string().min(1).max(128),
    model: z.string().min(1).max(256),
    reasoningEffort: z.string().min(1).max(64).optional(),
  }).strict().nullable().optional(),
}).strict();

/** @param {Record<string, unknown> | null | undefined} rawDeepseek @param {Record<string, string>} credentials */
function validateIncomingDeepseek(rawDeepseek, credentials) {
  if (!rawDeepseek) return null;
  if (!classifyPortableBaseUrl(rawDeepseek.baseURL).ok) {
    throw createCloudError('SSRF_TARGET_BLOCKED', 'Non-portable baseURL rejected');
  }
  const picked = pickWhitelistedProfile(rawDeepseek, ALLOWED_DEEPSEEK_KEYS);
  if (!picked) throw createCloudError('VALIDATION_ERROR', 'Unsupported deepseek provider profile');
  const ref = deepseekCredentialRef(picked.apiKeyEnv);
  if (!Object.hasOwn(credentials, ref)) throw createCloudError('VALIDATION_ERROR', 'Missing credential for deepseek provider');
  picked.apiKeyEnv = ref;
  return { profile: picked, ref };
}

/** @param {Record<string, Record<string, unknown>> | undefined} rawPiAi @param {Record<string, string>} credentials */
function validateIncomingPiAi(rawPiAi, credentials) {
  const entries = Object.entries(rawPiAi || {});
  if (entries.length > MAX_PROVIDERS) throw createCloudError('VALIDATION_ERROR', 'Too many providers in sync payload');
  /** @type {Record<string, Record<string, unknown>>} */
  const cleanPiAi = {};
  /** @type {string[]} */
  const refs = [];
  for (const [routeKey, rawProfile] of entries) {
    if (!ROUTE_KEY_RE.test(routeKey) || routeKey === 'deepseek-account') {
      throw createCloudError('VALIDATION_ERROR', `Disallowed provider route: ${routeKey}`);
    }
    if (!classifyPortableBaseUrl(rawProfile.baseURL).ok) {
      throw createCloudError('SSRF_TARGET_BLOCKED', `Disallowed baseURL for provider ${routeKey}`);
    }
    const picked = pickWhitelistedProfile(rawProfile, ALLOWED_PI_AI_PROFILE_KEYS);
    if (!picked) throw createCloudError('VALIDATION_ERROR', `Unsupported profile for provider ${routeKey}`);
    const ref = trimmed(picked.apiKeyEnv);
    if (!CRED_REF_RE.test(ref) || !Object.hasOwn(credentials, ref)) {
      throw createCloudError('VALIDATION_ERROR', `Missing or invalid apiKeyEnv for provider ${routeKey}`);
    }
    refs.push(ref);
    cleanPiAi[routeKey] = picked;
  }
  return { cleanPiAi, refs };
}

/**
 * Fail-closed validator for incoming `host.models.sync` peer payloads.
 * Re-checks whitelist, SSRF/loopback URLs, plain-JSON safety, and credential refs.
 * @param {unknown} raw
 */
function validateIncomingSyncPayload(raw) {
  const parsed = IncomingPayloadSchema.safeParse(raw);
  if (!parsed.success) throw createCloudError('VALIDATION_ERROR', 'Invalid model sync payload');
  const { deepseek, piAiProviders, credentials, defaultModel } = parsed.data;
  for (const ref of Object.keys(credentials)) {
    if (!CRED_REF_RE.test(ref)) throw createCloudError('VALIDATION_ERROR', `Invalid credential ref: ${ref}`);
  }
  const ds = validateIncomingDeepseek(deepseek, credentials);
  const { cleanPiAi, refs } = validateIncomingPiAi(piAiProviders, credentials);
  if (ds) refs.unshift(ds.ref);
  const providers = new Set(Object.keys(cleanPiAi));
  if (ds) providers.add('deepseek-official');
  return {
    version: /** @type {const} */ (1),
    deepseek: ds?.profile ?? null,
    piAiProviders: cleanPiAi,
    credentials: Object.fromEntries(refs.map(ref => [ref, credentials[ref]])),
    defaultModel: defaultModel && providers.has(defaultModel.provider) ? defaultModel : null,
  };
}

module.exports = {
  readLocalModelNamespacesFromDisk,
  createCredentialRefResolver,
  classifyPortableBaseUrl,
  extractLocalPortableModels,
  validateIncomingSyncPayload,
};
