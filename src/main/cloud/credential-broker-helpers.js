'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync, safeRemoveSync } = require('../../shared/fs-safe');
const {
  DEFAULT_ENVELOPE_SCHEME,
  assertRegularWriteTarget,
  canUseSafeStorage,
  createCloudError,
  decryptEnvelope,
  encryptPayload,
  errorCodeOf,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
  readFileNoFollowSync,
} = require('./crypto-envelope');

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const DEFAULT_MINT_MIN_TTL_SEC = 360;
const DEFAULT_CATALOG_TTL_MS = 15_000;
const DEFAULT_SECRET_TTL_MS = 15 * 60 * 1000;
const DEFAULT_OFFLINE_SECRET_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SECRET_TTL_MS = 24 * 60 * 60 * 1000;
const OFFLINE_SECRET_CACHE_FILENAME = 'cloud-synced-secrets.seal';
const POSIX_ENV_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const PERMANENT_CREDENTIAL_ERROR_CODES = new Set([
  'CREDENTIAL_REVOKED',
  'CREDENTIAL_NOT_FOUND',
  'CREDENTIAL_UNSEAL_DENIED',
  'DEVICE_TOMBSTONED',
  'DEVICE_REVOKED',
  'DEVICE_FOREIGN',
  'DEVICE_STOPPED',
  'AUTH_EPOCH_STALE',
  'UNAUTHORIZED',
  'FORBIDDEN',
]);

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'SERVER_UNREACHABLE',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** @type {Readonly<Record<string, readonly string[]>>} */
const PROVIDER_ENV_REFS = Object.freeze({
  deepseek: ['DEEPSEEK_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  xai: ['XAI_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  zhipu: ['ZHIPU_API_KEY'],
  siliconflow: ['SILICONFLOW_API_KEY'],
  cohere: ['COHERE_API_KEY'],
});

/** @type {Readonly<{ tierOrder: ReadonlyArray<'personal' | 'space' | 'server_default'>, blockServerFallback: boolean, preferredProvider?: string, preferredModel?: string }>} */
const DEFAULT_ROUTING_POLICY = Object.freeze({
  tierOrder: Object.freeze(/** @type {const} */ (['personal', 'space', 'server_default'])),
  blockServerFallback: false,
});

/**
 * Check whether a credential provider slug maps to a POSIX env reference.
 * @param {string} provider
 * @param {string} ref
 */
function providerMatchesEnvRef(provider, ref) {
  const norm = String(provider || '').trim().toLowerCase();
  if (!norm) return false;
  const known = PROVIDER_ENV_REFS[norm];
  if (known && known.includes(ref)) return true;
  const derived = `${norm.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase()}_API_KEY`;
  return derived === ref;
}

/**
 * Parse `<scope>/<id>` or bare `<id>` credential record keys safely.
 * @param {unknown} rawKey
 * @returns {{ scope: string | null, id: string } | null}
 */
function parseCredentialRecordKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\')) return null;
  const parts = trimmed.split('/');
  if (parts.length === 1) return { scope: null, id: parts[0] };
  if (parts.length === 2 && parts[0] && parts[1]) return { scope: parts[0], id: parts[1] };
  return null;
}

/**
 * Select active synced credentials matching `predicate`, ordered by routing tier preference.
 * @param {Array<Record<string, any>>} items
 * @param {{ tierOrder: ReadonlyArray<string> }} policy
 * @param {string | null} spaceId
 * @param {(item: Record<string, any>) => boolean} predicate
 */
function selectOrderedCloudCredentials(items, policy, spaceId, predicate) {
  const rank = (/** @type {string} */ scope) => {
    const idx = policy.tierOrder.indexOf(scope);
    return idx === -1 ? policy.tierOrder.length : idx;
  };
  return items
    .filter((item) => item && item.status !== 'reauth_required'
      && (item.scope === 'personal' || !spaceId || item.spaceId === spaceId)
      && predicate(item))
    .sort((a, b) => rank(a.scope) - rank(b.scope));
}

/**
 * Filter an env object down to string-valued POSIX environment entries.
 * @param {unknown} rawEnv
 * @returns {Record<string, string> | undefined}
 */
function normalizeEnvRecord(rawEnv) {
  if (!isPlainObject(rawEnv)) return undefined;
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * Normalize a list of non-secret environment variable names (`envKeys: string[]`).
 * Strictly accepts valid POSIX variable identifiers so secret values or malformed
 * strings can never enter metadata matching.
 * @param {unknown} rawKeys
 * @returns {string[]}
 */
function normalizeEnvKeys(rawKeys) {
  if (!Array.isArray(rawKeys)) return [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const item of rawKeys) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && trimmed.length <= 128 && POSIX_ENV_REF_RE.test(trimmed)) {
      seen.add(trimmed);
    }
  }
  return Array.from(seen);
}

/**
 * Merge multiple candidate `envKeys` arrays into a deduplicated valid list.
 * @param {...unknown} lists
 * @returns {string[]}
 */
function mergeEnvKeys(...lists) {
  /** @type {string[]} */
  const combined = [];
  for (const list of lists) {
    if (Array.isArray(list)) combined.push(...list);
  }
  return normalizeEnvKeys(combined);
}

/**
 * Normalize a credential metadata item returned by `GET /api/v1/credentials`,
 * preserving all non-secret metadata fields and a normalized `envKeys: string[]`.
 * @param {any} item
 */
function normalizeCredentialMetadataItem(item) {
  if (!isPlainObject(item)) return item;
  return {
    ...item,
    envKeys: normalizeEnvKeys(item.envKeys),
  };
}

/**
 * True when credential metadata declares `ref` in its non-secret `envKeys` array.
 * @param {Record<string, any> | null | undefined} item
 * @param {string} ref
 * @returns {boolean}
 */
function credentialHasEnvKey(item, ref) {
  if (!item || !Array.isArray(item.envKeys) || !ref) return false;
  return item.envKeys.includes(ref);
}

/**
 * @typedef {object} CachedApiKeySecret
 * @property {string} id
 * @property {string} provider
 * @property {string} scope
 * @property {string | null} spaceId
 * @property {string} [apiKey]
 * @property {Record<string, string>} [env]
 * @property {string[]} envKeys
 * @property {string} [maskedPreview]
 * @property {number} cachedAtMs
 * @property {number} expiresAtMs
 * @property {number} offlineExpiresAtMs
 */

/**
 * Clone a cached API-key secret entry so callers cannot mutate internal cache state.
 * @param {CachedApiKeySecret} entry
 * @returns {CachedApiKeySecret}
 */
function cloneSecretEntry(entry) {
  return {
    ...entry,
    ...(entry.env ? { env: { ...entry.env } } : {}),
    envKeys: [...entry.envKeys],
  };
}

/**
 * Compute bounded RAM and offline TTL timestamps for an unsealed API-key secret.
 * @param {Record<string, any>} raw
 * @param {number} nowMs
 * @param {number} secretTtlMs
 * @param {number} offlineCacheTtlMs
 */
function computeUnsealExpiries(raw, nowMs, secretTtlMs, offlineCacheTtlMs) {
  const defaultRamExp = nowMs + secretTtlMs;
  let serverExp = Number.POSITIVE_INFINITY;
  if (Number.isFinite(raw.expiresAtMs) && Number(raw.expiresAtMs) > nowMs) {
    serverExp = Math.trunc(Number(raw.expiresAtMs));
  } else if (Number.isFinite(raw.ttlSec) && Number(raw.ttlSec) > 0) {
    serverExp = nowMs + Math.trunc(Number(raw.ttlSec) * 1000);
  }
  const expiresAtMs = Math.min(defaultRamExp, serverExp);
  const offlineExpiresAtMs = Math.max(expiresAtMs, nowMs + offlineCacheTtlMs);
  return { expiresAtMs, offlineExpiresAtMs };
}

/**
 * Pick the first non-empty trimmed string from candidate values.
 * @param {...unknown} values
 * @returns {string}
 */
function pickTrimmedString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

/**
 * Extract validated `apiKey` and `env` secret material from an unseal payload,
 * stripping OAuth refresh / client-secret fields.
 * @param {Record<string, any>} rawInput
 */
function extractUnsealedSecretMaterial(rawInput) {
  const secretObj = isPlainObject(rawInput.secret) ? rawInput.secret : rawInput;
  const apiKey = typeof secretObj.apiKey === 'string' && secretObj.apiKey.length > 0
    ? secretObj.apiKey
    : (typeof secretObj.key === 'string' && secretObj.key.length > 0 ? secretObj.key : undefined);
  const normalizedEnv = normalizeEnvRecord(secretObj.env ?? rawInput.env);
  const env = normalizedEnv && Object.keys(normalizedEnv).length > 0 ? normalizedEnv : undefined;
  if (!apiKey && !env) {
    throw createCloudError('CREDENTIAL_INVALID', 'Unsealed credential response is missing apiKey and env material');
  }
  return { apiKey, env };
}

/**
 * Normalize and validate an unsealed `api_key` payload returned by
 * `POST /api/v1/credentials/:id/unseal`. Strips any OAuth refresh or client-secret
 * fields and enforces bounded TTLs.
 * @param {unknown} rawInput
 * @param {string} credentialId
 * @param {Record<string, any> | null | undefined} metadata
 * @param {number} nowMs
 * @param {number} secretTtlMs
 * @param {number} offlineCacheTtlMs
 * @returns {CachedApiKeySecret}
 */
function normalizeUnsealedApiKey(rawInput, credentialId, metadata, nowMs, secretTtlMs, offlineCacheTtlMs) {
  if (!isPlainObject(rawInput)) {
    throw createCloudError('CREDENTIAL_INVALID', 'Unsealed credential response must be an object');
  }
  const { apiKey, env } = extractUnsealedSecretMaterial(rawInput);
  const provider = pickTrimmedString(rawInput.provider, metadata?.provider);
  const scope = rawInput.scope === 'space' || metadata?.scope === 'space' ? 'space' : 'personal';
  const spaceId = pickTrimmedString(rawInput.spaceId, metadata?.spaceId) || null;
  const maskedPreview = pickTrimmedString(rawInput.maskedPreview, metadata?.maskedPreview) || undefined;
  const envKeys = mergeEnvKeys(rawInput.envKeys, metadata?.envKeys, env ? Object.keys(env) : []);
  const { expiresAtMs, offlineExpiresAtMs } = computeUnsealExpiries(rawInput, nowMs, secretTtlMs, offlineCacheTtlMs);
  return {
    id: credentialId,
    provider,
    scope,
    spaceId,
    ...(apiKey ? { apiKey } : {}),
    ...(env ? { env } : {}),
    envKeys,
    ...(maskedPreview ? { maskedPreview } : {}),
    cachedAtMs: nowMs,
    expiresAtMs,
    offlineExpiresAtMs,
  };
}

/**
 * Synthesize non-secret catalog metadata items from unexpired sealed offline entries
 * for seamless read-through during brief offline periods.
 * @param {Map<string, CachedApiKeySecret>} entries
 * @param {number} nowMs
 * @returns {Array<Record<string, any>>}
 */
function synthesizeOfflineCatalogItems(entries, nowMs) {
  /** @type {Array<Record<string, any>>} */
  const items = [];
  for (const entry of entries.values()) {
    if (!entry || entry.offlineExpiresAtMs <= nowMs) continue;
    items.push({
      id: entry.id,
      scope: entry.scope,
      spaceId: entry.spaceId,
      provider: entry.provider,
      authKind: 'api_key',
      status: 'active',
      envKeys: [...entry.envKeys],
      ...(entry.maskedPreview ? { maskedPreview: entry.maskedPreview } : {}),
    });
  }
  return items;
}

/**
 * True when an error indicates the credential or device is permanently denied/revoked
 * and any cached local copy MUST be evicted fail-closed.
 * @param {unknown} error
 * @returns {boolean}
 */
function isPermanentCredentialError(error) {
  if (!error || typeof error !== 'object') return false;
  const status = typeof /** @type {any} */ (error).status === 'number' ? Number(/** @type {any} */ (error).status) : 0;
  if (status === 401 || status === 403 || status === 404 || status === 410) return true;
  return PERMANENT_CREDENTIAL_ERROR_CODES.has(errorCodeOf(error));
}

/**
 * True when an error represents a transient network/5xx outage where an unexpired
 * sealed offline cache entry may continue serving reads.
 * @param {unknown} error
 * @returns {boolean}
 */
function isTransientNetworkError(error) {
  if (!error || typeof error !== 'object') return false;
  if (isPermanentCredentialError(error)) return false;
  if (/** @type {any} */ (error).name === 'AbortError') return false;
  const status = typeof /** @type {any} */ (error).status === 'number' ? Number(/** @type {any} */ (error).status) : 0;
  if (status >= 500 || status === 408 || status === 429) return true;
  if (status >= 400 && status < 500) return false;
  const code = errorCodeOf(error);
  if (TRANSIENT_NETWORK_ERROR_CODES.has(code)) return true;
  if (error instanceof TypeError) return true;
  return status === 0 && !code;
}

/**
 * Physically remove `cloud-synced-secrets.seal` if present.
 * Never throws if missing; returns whether a file existed.
 * @param {string | null} filePath
 * @returns {boolean}
 */
function removeOfflineSecretSeal(filePath) {
  if (!filePath) return false;
  let existed = false;
  try {
    fs.lstatSync(filePath);
    existed = true;
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return false;
    existed = true;
  }
  safeRemoveSync(filePath);
  return existed;
}

/**
 * Sanitize one decrypted entry from `cloud-synced-secrets.seal`.
 * @param {string} id
 * @param {unknown} raw
 * @param {number} nowMs
 * @returns {CachedApiKeySecret | null}
 */
function sanitizeSealedSecretEntry(id, raw, nowMs) {
  if (!isPlainObject(raw)) return null;
  const offlineExpiresAtMs = Number(raw.offlineExpiresAtMs);
  if (!Number.isFinite(offlineExpiresAtMs) || offlineExpiresAtMs <= nowMs) return null;
  const apiKey = typeof raw.apiKey === 'string' && raw.apiKey.length > 0 ? raw.apiKey : undefined;
  const normalizedEnv = normalizeEnvRecord(raw.env);
  const env = normalizedEnv && Object.keys(normalizedEnv).length > 0 ? normalizedEnv : undefined;
  if (!apiKey && !env) return null;
  const maskedPreview = pickTrimmedString(raw.maskedPreview) || undefined;
  return {
    id,
    provider: pickTrimmedString(raw.provider),
    scope: raw.scope === 'space' ? 'space' : 'personal',
    spaceId: pickTrimmedString(raw.spaceId) || null,
    ...(apiKey ? { apiKey } : {}),
    ...(env ? { env } : {}),
    envKeys: mergeEnvKeys(raw.envKeys, env ? Object.keys(env) : []),
    ...(maskedPreview ? { maskedPreview } : {}),
    cachedAtMs: Number.isFinite(raw.cachedAtMs) ? Math.trunc(Number(raw.cachedAtMs)) : nowMs,
    expiresAtMs: Number.isFinite(raw.expiresAtMs) ? Math.trunc(Number(raw.expiresAtMs)) : 0,
    offlineExpiresAtMs: Math.trunc(offlineExpiresAtMs),
  };
}

/**
 * Normalize numeric broker timing options with safe defaults and bounds.
 * @param {Record<string, any>} options
 */
function normalizeBrokerTimings(options) {
  const minSafeTtlMs = Number.isFinite(options.minSafeTtlMs) && Number(options.minSafeTtlMs) >= FIVE_MINUTES_MS
    ? Number(options.minSafeTtlMs)
    : FIVE_MINUTES_MS;
  const catalogTtlMs = Number.isFinite(options.catalogTtlMs) && Number(options.catalogTtlMs) >= 0
    ? Math.trunc(Number(options.catalogTtlMs))
    : DEFAULT_CATALOG_TTL_MS;
  const secretTtlMs = Number.isFinite(options.secretTtlMs) && Number(options.secretTtlMs) > 0
    ? Math.min(MAX_SECRET_TTL_MS, Math.trunc(Number(options.secretTtlMs)))
    : DEFAULT_SECRET_TTL_MS;
  const offlineCacheTtlMs = Number.isFinite(options.offlineCacheTtlMs) && Number(options.offlineCacheTtlMs) > 0
    ? Math.trunc(Number(options.offlineCacheTtlMs))
    : DEFAULT_OFFLINE_SECRET_TTL_MS;
  return { minSafeTtlMs, catalogTtlMs, secretTtlMs, offlineCacheTtlMs };
}

/**
 * Build request body for `POST /api/v1/credentials/:id/unseal`.
 * @param {{ spaceId?: string | null, deviceId?: string | null, metadata?: Record<string, any> | null }} opts
 * @param {(() => string | null | undefined) | null} getDeviceId
 * @returns {Record<string, string>}
 */
function buildUnsealRequestBody(opts, getDeviceId) {
  /** @type {Record<string, string>} */
  const body = {};
  const spaceId = pickTrimmedString(opts?.spaceId, opts?.metadata?.spaceId);
  if (spaceId) body.spaceId = spaceId;
  const deviceId = pickTrimmedString(opts?.deviceId, getDeviceId ? getDeviceId() : null);
  if (deviceId) body.deviceId = deviceId;
  return body;
}

/**
 * Build a bounded-TTL cached API-key entry immediately after uploading a credential.
 * @param {{ payload: Record<string, any>, meta: Record<string, any>, provider: string, effectiveSpaceId: string | null, nowMs: number, secretTtlMs: number, offlineCacheTtlMs: number }} params
 * @returns {CachedApiKeySecret}
 */
function buildUploadedSecretEntry({ payload, meta, provider, effectiveSpaceId, nowMs, secretTtlMs, offlineCacheTtlMs }) {
  const rawEnv = normalizeEnvRecord(payload.secret?.env);
  const env = rawEnv && Object.keys(rawEnv).length > 0 ? rawEnv : undefined;
  const apiKey = typeof payload.secret?.apiKey === 'string' && payload.secret.apiKey ? payload.secret.apiKey : undefined;
  const maskedPreview = pickTrimmedString(meta.maskedPreview) || undefined;
  return {
    id: String(meta.id),
    provider,
    scope: payload.scope,
    spaceId: effectiveSpaceId,
    ...(apiKey ? { apiKey } : {}),
    ...(env ? { env } : {}),
    envKeys: mergeEnvKeys(meta.envKeys, env ? Object.keys(env) : []),
    ...(maskedPreview ? { maskedPreview } : {}),
    cachedAtMs: nowMs,
    expiresAtMs: nowMs + secretTtlMs,
    offlineExpiresAtMs: nowMs + offlineCacheTtlMs,
  };
}

/**
 * Load non-secret 3-tier model routing preferences from disk into `routingPolicies`.
 * @param {string | null} routingFilePath
 * @param {Map<string, ReturnType<typeof normalizeRoutingPolicy>>} routingPolicies
 */
function loadRoutingPoliciesFromDisk(routingFilePath, routingPolicies) {
  if (!routingFilePath) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(routingFilePath, 'utf8'));
    if (!isPlainObject(parsed)) return;
    for (const [key, policy] of Object.entries(parsed)) {
      try {
        routingPolicies.set(key, normalizeRoutingPolicy(policy));
      } catch {
        // Ignore malformed per-space routing entry while keeping valid entries.
      }
    }
  } catch {
    // Missing routing preference file defaults cleanly to built-in 3-tier order.
  }
}

/**
 * Persist non-secret 3-tier routing policies atomically.
 * @param {string | null} routingFilePath
 * @param {Map<string, ReturnType<typeof normalizeRoutingPolicy>>} routingPolicies
 */
function saveRoutingPoliciesToDisk(routingFilePath, routingPolicies) {
  if (!routingFilePath) return;
  fs.mkdirSync(path.dirname(routingFilePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(routingPolicies.entries()), null, 2);
  atomicWriteFileSync(routingFilePath, serialized, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Match a credential metadata item against a `read-record` key (`llm-pi-ai/<provider>`, `<id>`, or `envKeys`).
 * @param {Record<string, any>} item
 * @param {{ scope: string | null, id: string }} parsed
 * @param {string} idLower
 * @returns {boolean}
 */
function matchesDesktopRecordKey(item, parsed, idLower) {
  if ((!parsed.scope || parsed.scope === 'llm-pi-ai') && String(item.provider || '').toLowerCase() === idLower) return true;
  if (item.id === parsed.id) return true;
  return item.authKind === 'api_key'
    && (!parsed.scope || parsed.scope === 'env' || parsed.scope === 'mcp')
    && credentialHasEnvKey(item, parsed.id);
}

/**
 * Format an unsealed `api_key` secret as a Mode A desktop `read-record` response.
 * @param {CachedApiKeySecret | null} secret
 */
function formatDesktopApiKeyRecord(secret) {
  if (!secret || (!secret.apiKey && !secret.env)) return null;
  return {
    ok: true,
    hit: true,
    source: 'cloud-sync',
    record: {
      kind: 'api-key',
      ...(secret.apiKey ? { key: secret.apiKey } : {}),
      ...(secret.env ? { env: { ...secret.env } } : {}),
    },
  };
}

/**
 * Verify that decrypted offline seal payload matches `[serverOrigin, userId]`.
 * @param {Record<string, unknown>} data
 * @param {string} serverOrigin
 * @param {string} userId
 * @returns {boolean}
 */
function matchesSealScope(data, serverOrigin, userId) {
  let storedOrigin = '';
  try {
    storedOrigin = normalizeServerOrigin(data.serverOrigin);
  } catch {
    return false;
  }
  const storedUserId = typeof data.userId === 'string' ? data.userId.trim() : '';
  return storedOrigin === serverOrigin && storedUserId === userId;
}

/**
 * Read and decrypt `cloud-synced-secrets.seal` bound to `[serverOrigin, userId]`.
 * Fails closed on unavailable keychain, plaintext tampering, corrupt ciphertext,
 * or account/origin mismatch (wiping mismatched/corrupt files).
 * @param {{
 *   filePath: string | null,
 *   safeStorage: import('./crypto-envelope').SafeStorageLike | null,
 *   serverOrigin: string,
 *   userId: string,
 *   nowMs: number,
 * }} params
 * @returns {{ status: 'ok' | 'empty' | 'unbound' | 'keychain-unavailable' | 'invalid' | 'scope-mismatch', entries: Map<string, CachedApiKeySecret> }}
 */
function readOfflineSecretSeal({ filePath, safeStorage, serverOrigin, userId, nowMs }) {
  /** @type {Map<string, CachedApiKeySecret>} */
  const entries = new Map();
  if (!filePath || !serverOrigin || !userId) return { status: 'unbound', entries };
  const read = readFileNoFollowSync(filePath);
  if (read.status === 'missing') return { status: 'empty', entries };
  if (read.status !== 'ok') return { status: 'invalid', entries };
  /** @type {unknown} */
  let parsed;
  try { parsed = JSON.parse(read.text); } catch { removeOfflineSecretSeal(filePath); return { status: 'invalid', entries }; }
  const decrypted = decryptEnvelope(safeStorage, parsed, DEFAULT_ENVELOPE_SCHEME);
  if (!decrypted.ok) {
    if (decrypted.reason === 'keychain-unavailable') return { status: 'keychain-unavailable', entries };
    removeOfflineSecretSeal(filePath);
    return { status: 'invalid', entries };
  }
  const data = decrypted.data;
  if (!isPlainObject(data) || data.version !== 1 || !isPlainObject(data.entries)) {
    removeOfflineSecretSeal(filePath);
    return { status: 'invalid', entries };
  }
  if (!matchesSealScope(data, serverOrigin, userId)) {
    removeOfflineSecretSeal(filePath);
    return { status: 'scope-mismatch', entries };
  }
  for (const [id, rawEntry] of Object.entries(data.entries)) {
    const clean = sanitizeSealedSecretEntry(id, rawEntry, nowMs);
    if (clean) entries.set(id, clean);
  }
  return { status: 'ok', entries };
}

/**
 * Persist unexpired API-key secrets encrypted via `dpapi-safeStorage-v1` bound to `[serverOrigin, userId]`.
 * When `safeStorage` is unavailable or encryption throws, degrades strictly to volatile RAM-only (zero plaintext fallback).
 * @param {{ filePath: string | null, safeStorage: import('./crypto-envelope').SafeStorageLike | null, serverOrigin: string, userId: string, entries: Map<string, CachedApiKeySecret>, nowMs: number }} params
 * @returns {{ persisted: boolean, reason: string }}
 */
function writeOfflineSecretSeal({ filePath, safeStorage, serverOrigin, userId, entries, nowMs }) {
  if (!filePath || !serverOrigin || !userId) return { persisted: false, reason: 'unbound' };
  /** @type {Record<string, CachedApiKeySecret>} */
  const liveEntries = {};
  let count = 0;
  for (const [id, entry] of entries.entries()) {
    if (entry && entry.offlineExpiresAtMs > nowMs && (entry.apiKey || entry.env)) {
      liveEntries[id] = cloneSecretEntry(entry);
      count += 1;
    }
  }
  if (count === 0) { removeOfflineSecretSeal(filePath); return { persisted: false, reason: 'empty' }; }
  if (!canUseSafeStorage(safeStorage)) return { persisted: false, reason: 'keychain-unavailable' };
  try {
    const payload = { version: 1, serverOrigin, userId, updatedAtMs: nowMs, entries: liveEntries };
    const envelope = encryptPayload(safeStorage, payload, DEFAULT_ENVELOPE_SCHEME);
    assertRegularWriteTarget(filePath);
    atomicWriteFileSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    return { persisted: true, reason: 'ok' };
  } catch {
    // Keychain unavailable or encryption failed: strictly degrade to RAM-only (zero plaintext fallback).
    return { persisted: false, reason: 'encrypt-failed' };
  }
}

/**
 * Strip `refreshToken` and client-secret properties so Mode A local inference receives only short-lived `accessToken`.
 * @param {Record<string, any>} raw
 * @returns {{ credentialId: string, provider: string, accessToken: string, tokenType: string, expiresAtMs: number, expiresInSec: number, refreshed: boolean, source: 'cloud-broker' }}
 */
function sanitizeInferenceCredential(raw) {
  const credentialId = normalizeNonEmptyId(raw.credentialId, 'credentialId', 256);
  const provider = normalizeNonEmptyId(raw.provider, 'provider', 128);
  const accessToken = normalizeNonEmptyId(raw.accessToken, 'accessToken', 16_384);
  const expiresAtMs = Number(raw.expiresAtMs);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
    throw createCloudError('CREDENTIAL_INVALID', 'Brokered access token is missing valid expiresAtMs');
  }
  return {
    credentialId,
    provider,
    accessToken,
    tokenType: typeof raw.tokenType === 'string' && raw.tokenType.trim() ? raw.tokenType.trim() : 'Bearer',
    expiresAtMs: Math.trunc(expiresAtMs),
    expiresInSec: Number.isFinite(raw.expiresInSec) ? Math.max(0, Math.trunc(Number(raw.expiresInSec))) : 0,
    refreshed: Boolean(raw.refreshed),
    source: 'cloud-broker',
  };
}

/** Parse API JSON wrapper `{ ok, data, error }`. @param {Response} response @param {string} fallbackCode @returns {Promise<any>} */
async function readCloudApiJson(response, fallbackCode) {
  const payload = /** @type {any} */ (await response.json().catch(() => null));
  if (!response.ok || (payload && payload.ok === false)) {
    const err = payload && payload.error;
    const code = err && typeof err.code === 'string' ? err.code : fallbackCode;
    const message = err && typeof err.message === 'string' ? err.message : `Cloud API request failed with HTTP ${response.status}`;
    const error = createCloudError(code, message);
    /** @type {any} */ (error).status = response.status;
    throw error;
  }
  return payload && payload.ok === true && 'data' in payload ? payload.data : payload;
}

/** Validate and normalize 3-tier model routing policy (`personal > space > server_default`). @param {unknown} rawPolicy @returns {{ tierOrder: Array<'personal' | 'space' | 'server_default'>, blockServerFallback: boolean, preferredProvider?: string, preferredModel?: string }} */
function normalizeRoutingPolicy(rawPolicy) {
  if (!isPlainObject(rawPolicy)) throw createCloudError('VALIDATION_ERROR', 'routing policy must be a plain object');
  const allowed = new Set(['personal', 'space', 'server_default']);
  /** @type {Array<'personal' | 'space' | 'server_default'>} */
  const tierOrder = [];
  if (Array.isArray(rawPolicy.tierOrder)) {
    for (const tier of rawPolicy.tierOrder) {
      if (typeof tier !== 'string' || !allowed.has(tier) || tierOrder.includes(/** @type {any} */ (tier))) {
        throw createCloudError('VALIDATION_ERROR', `Invalid routing tier: ${String(tier)}`);
      }
      tierOrder.push(/** @type {any} */ (tier));
    }
  }
  for (const fallbackTier of DEFAULT_ROUTING_POLICY.tierOrder) {
    if (!tierOrder.includes(fallbackTier)) tierOrder.push(fallbackTier);
  }
  /** @type {{ tierOrder: Array<'personal' | 'space' | 'server_default'>, blockServerFallback: boolean, preferredProvider?: string, preferredModel?: string }} */
  const normalized = { tierOrder, blockServerFallback: rawPolicy.blockServerFallback === true };
  if (typeof rawPolicy.preferredProvider === 'string' && rawPolicy.preferredProvider.trim()) normalized.preferredProvider = rawPolicy.preferredProvider.trim();
  if (typeof rawPolicy.preferredModel === 'string' && rawPolicy.preferredModel.trim()) normalized.preferredModel = rawPolicy.preferredModel.trim();
  return normalized;
}

module.exports = {
  DEFAULT_MINT_MIN_TTL_SEC,
  OFFLINE_SECRET_CACHE_FILENAME,
  POSIX_ENV_REF_RE,
  DEFAULT_ROUTING_POLICY,
  providerMatchesEnvRef,
  parseCredentialRecordKey,
  selectOrderedCloudCredentials,
  normalizeCredentialMetadataItem,
  credentialHasEnvKey,
  cloneSecretEntry,
  normalizeUnsealedApiKey,
  normalizeBrokerTimings,
  buildUnsealRequestBody,
  buildUploadedSecretEntry,
  loadRoutingPoliciesFromDisk,
  saveRoutingPoliciesToDisk,
  matchesDesktopRecordKey,
  formatDesktopApiKeyRecord,
  synthesizeOfflineCatalogItems,
  isPermanentCredentialError,
  isTransientNetworkError,
  removeOfflineSecretSeal,
  readOfflineSecretSeal,
  writeOfflineSecretSeal,
  sanitizeInferenceCredential,
  readCloudApiJson,
  normalizeRoutingPolicy,
};
