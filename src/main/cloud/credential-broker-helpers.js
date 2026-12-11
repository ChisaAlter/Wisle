'use strict';

const { createCloudError, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const DEFAULT_MINT_MIN_TTL_SEC = 360;
const DEFAULT_CATALOG_TTL_MS = 15_000;
const POSIX_ENV_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
 * Strip `refreshToken` and client-secret properties so Mode A local inference
 * receives only short-lived `accessToken` material and `pi-ai`'s 5-minute
 * background refresh path is never triggered.
 * @param {Record<string, any>} raw
 * @returns {{
 *   credentialId: string,
 *   provider: string,
 *   accessToken: string,
 *   tokenType: string,
 *   expiresAtMs: number,
 *   expiresInSec: number,
 *   refreshed: boolean,
 *   source: 'cloud-broker',
 * }}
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

/**
 * Parse API JSON wrapper `{ ok, data, error }`.
 * @param {Response} response
 * @param {string} fallbackCode
 * @returns {Promise<any>}
 */
async function readCloudApiJson(response, fallbackCode) {
  const payload = /** @type {any} */ (await response.json().catch(() => null));
  if (!response.ok || (payload && payload.ok === false)) {
    const err = payload && payload.error;
    const code = err && typeof err.code === 'string' ? err.code : fallbackCode;
    const message = err && typeof err.message === 'string'
      ? err.message
      : `Cloud API request failed with HTTP ${response.status}`;
    const error = createCloudError(code, message);
    /** @type {any} */ (error).status = response.status;
    throw error;
  }
  if (payload && payload.ok === true && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

/**
 * Validate and normalize 3-tier model routing policy (`personal > space > server_default`).
 * @param {unknown} rawPolicy
 * @returns {{ tierOrder: Array<'personal' | 'space' | 'server_default'>, blockServerFallback: boolean, preferredProvider?: string, preferredModel?: string }}
 */
function normalizeRoutingPolicy(rawPolicy) {
  if (!isPlainObject(rawPolicy)) {
    throw createCloudError('VALIDATION_ERROR', 'routing policy must be a plain object');
  }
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
  const normalized = {
    tierOrder,
    blockServerFallback: rawPolicy.blockServerFallback === true,
  };
  if (typeof rawPolicy.preferredProvider === 'string' && rawPolicy.preferredProvider.trim()) {
    normalized.preferredProvider = rawPolicy.preferredProvider.trim();
  }
  if (typeof rawPolicy.preferredModel === 'string' && rawPolicy.preferredModel.trim()) {
    normalized.preferredModel = rawPolicy.preferredModel.trim();
  }
  return normalized;
}

module.exports = {
  FIVE_MINUTES_MS,
  DEFAULT_MINT_MIN_TTL_SEC,
  DEFAULT_CATALOG_TTL_MS,
  POSIX_ENV_REF_RE,
  DEFAULT_ROUTING_POLICY,
  providerMatchesEnvRef,
  parseCredentialRecordKey,
  selectOrderedCloudCredentials,
  normalizeEnvRecord,
  sanitizeInferenceCredential,
  readCloudApiJson,
  normalizeRoutingPolicy,
};
