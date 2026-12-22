/**
 * Shared pure validation and normalization helpers for Wisle Cloud linked
 * servers and billing subscriptions (`src/shared/cloud-validation.mjs`, mirrored
 * verbatim at `mobile/web/cloud/cloud-validation.js` for the standalone mobile SPA).
 *
 * Zero Node.js built-in imports and zero DOM dependencies so this single ESM
 * module executes natively in browser ESM (mobile/web SPA) and synchronously
 * via Node `require()` in the Electron main process.
 */

const OIDC_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_PLAN_IDS = new Set(['free', 'pro', 'max']);
const VALID_MACHINE_SIZES = new Set(['s_1c2g', 's_2c2g', 'm_2c4g']);

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   serverOrigin: string,
 *   serverId: string | null,
 *   oidcProviderId: string,
 *   oidcClientId: string,
 *   redirectUri: string,
 *   allowAnyWisleUser: boolean,
 *   createdAtMs: number,
 *   updatedAtMs: number,
 *   lastUsedAtMs: number | null,
 * }} CloudLinkedServer
 * @typedef {{
 *   server: CloudLinkedServer,
 *   oidcClientSecret: string,
 *   oidcIssuer: string,
 *   oidcEnvSnippet: string,
 * }} CloudLinkedServerSecretReceipt
 * @typedef {{
 *   subscriptionId: string | null,
 *   ownerUserId: string | null,
 *   planId: string,
 *   planName: string,
 *   status: string,
 *   billingCycle: string,
 *   source: string,
 *   includedComputeMinutes: number,
 *   usedComputeMinutes: number,
 *   remainingComputeMinutes: number,
 *   currentPeriodStartMs: number | null,
 *   currentPeriodEndMs: number | null,
 *   activeSandboxes: number,
 *   maxConcurrentSandboxes: number,
 *   allowedMachineSizes: string[],
 *   defaultMachineSize: string | null,
 *   sandboxDiskGb: number,
 *   bundleStorageGb: number,
 *   allowCloudSandbox: boolean,
 *   allowHandoff: boolean,
 *   allowBundleSync: boolean,
 *   maxSyncedCredentials: number,
 *   enforcementEnabled: boolean,
 *   paidBillingEnabled: boolean,
 * }} CloudSubscriptionSummary
 */

/**
 * Structured error thrown by shared cloud validation helpers.
 * Target adapters map `code`, `reason`, and `details` into `createCloudError`
 * (desktop main process) or localized `CloudGatewayError` (mobile web).
 */
export class CloudValidationError extends Error {
  /**
   * @param {'VALIDATION_ERROR' | 'INVALID_RESPONSE'} code
   * @param {string} reason
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, reason, message, details = {}) {
    super(message);
    this.name = 'CloudValidationError';
    this.code = code;
    this.reason = reason;
    this.details = details;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function hasAsciiControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1F || code === 0x7F) return true;
  }
  return false;
}

/**
 * Validate a non-empty single-line text identifier without NUL or newline characters.
 * @param {unknown} value
 * @param {string} fieldName
 * @param {number} [maxLength]
 * @returns {string}
 */
export function normalizeNonEmptyText(value, fieldName, maxLength = 4096) {
  if (typeof value !== 'string') {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'FIELD_NOT_STRING',
      `${fieldName} must be a non-empty string`,
      { fieldName },
    );
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\0\r\n]/.test(trimmed)) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'FIELD_INVALID_TEXT',
      `${fieldName} is empty or contains invalid characters`,
      { fieldName },
    );
  }
  return trimmed;
}

/**
 * Validate a non-empty multi-line text field (such as a `.env` snippet) without NUL bytes.
 * @param {unknown} value
 * @param {string} fieldName
 * @param {number} [maxLength]
 * @returns {string}
 */
function normalizeMultilineSnippet(value, fieldName, maxLength = 8192) {
  if (typeof value !== 'string') {
    throw new CloudValidationError(
      'INVALID_RESPONSE',
      'SNIPPET_NOT_STRING',
      `${fieldName} must be a non-empty string`,
      { fieldName },
    );
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || trimmed.includes('\0')) {
    throw new CloudValidationError(
      'INVALID_RESPONSE',
      'SNIPPET_INVALID',
      `${fieldName} is empty or contains invalid characters`,
      { fieldName },
    );
  }
  return trimmed;
}

/**
 * Check whether a hostname resolves to a loopback or RFC1918/link-local private IPv4 address.
 * @param {string} host
 * @returns {boolean}
 */
export function isLocalOrPrivateHost(host) {
  const clean = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return true;
  const parts = clean.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return (
    a === 10
    || a === 127
    || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254)
  );
}

/**
 * Check scheme prefix before URL parsing so schemeless hostnames and unsupported schemes
 * fail deterministically in canonical order.
 * @param {string} trimmed
 */
function assertHttpOrHttpsScheme(trimmed) {
  if (/^https?:\/\//i.test(trimmed)) return;
  const hasExplicitScheme =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$|\?|#))/.test(trimmed);
  if (hasExplicitScheme) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_UNSUPPORTED_SCHEME',
      'serverOrigin must use http or https protocol',
    );
  }
  throw new CloudValidationError(
    'VALIDATION_ERROR',
    'ORIGIN_MISSING_SCHEME',
    'serverOrigin must include an http:// or https:// scheme',
  );
}

/**
 * Parse a scheme-validated origin URL and ensure it is http(s) with a non-null origin.
 * @param {string} trimmed
 * @returns {URL}
 */
function parseHttpOriginUrl(trimmed) {
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CloudValidationError('VALIDATION_ERROR', 'ORIGIN_INVALID_URL', 'serverOrigin must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_UNSUPPORTED_SCHEME',
      `Unsupported serverOrigin protocol: ${parsed.protocol}`,
    );
  }
  if (!parsed.origin || parsed.origin === 'null') {
    throw new CloudValidationError('VALIDATION_ERROR', 'ORIGIN_INVALID_URL', 'serverOrigin must be a valid http(s) URL');
  }
  return parsed;
}

/**
 * Enforce credential-free, bare, non-unspecified, and HTTPS-for-public origin invariants.
 * @param {URL} parsed
 * @param {string} trimmed
 */
function assertSafeLinkedOrigin(parsed, trimmed) {
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_EMBEDDED_CREDENTIALS',
      'serverOrigin must not contain embedded credentials',
    );
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '' || /[?#]/.test(trimmed)) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_NOT_BARE',
      'serverOrigin must be a bare origin without path, query, or hash',
    );
  }
  if (parsed.hostname === '0.0.0.0' || parsed.hostname === '::' || parsed.hostname === '[::]') {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_UNSPECIFIED_BIND',
      'serverOrigin cannot use an unspecified bind address',
    );
  }
  if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(parsed.hostname)) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_PUBLIC_HTTP',
      'Public federated serverOrigin must use HTTPS',
    );
  }
}

/**
 * Validate a strict federated server origin in one canonical sequence:
 * 1. Non-empty string
 * 2. No ASCII control characters
 * 3. Explicit `http://` or `https://` scheme (rejects schemeless hostnames & unsupported schemes)
 * 4. Valid URL with non-null origin
 * 5. No embedded credentials (`username` / `password`)
 * 6. Bare origin without path, query, or hash
 * 7. No unspecified bind addresses (`0.0.0.0`, `::`, `[::]`)
 * 8. Public `http:` origins rejected (HTTPS required outside local/private hosts)
 *
 * @param {unknown} rawOrigin
 * @returns {string}
 */
export function validateLinkedServerOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
    throw new CloudValidationError('VALIDATION_ERROR', 'ORIGIN_EMPTY', 'serverOrigin must be a valid http(s) URL');
  }
  if (hasAsciiControlChar(rawOrigin)) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'ORIGIN_CONTROL_CHARS',
      'serverOrigin must not contain control characters',
    );
  }
  const trimmed = rawOrigin.trim();
  assertHttpOrHttpsScheme(trimmed);
  const parsed = parseHttpOriginUrl(trimmed);
  assertSafeLinkedOrigin(parsed, trimmed);
  return parsed.origin;
}

/**
 * Normalize an OIDC provider identifier (defaults to `'wisle'` when empty).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeOidcProviderId(value) {
  if (value === undefined || value === null || value === '') return 'wisle';
  const clean = normalizeNonEmptyText(value, 'oidcProviderId', 64);
  if (!OIDC_PROVIDER_ID_RE.test(clean)) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'INVALID_PROVIDER_ID',
      `Invalid oidcProviderId: ${clean}`,
      { fieldName: 'oidcProviderId' },
    );
  }
  return clean;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
export function toFiniteMs(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function toNullableMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

/**
 * Normalize a single non-sensitive linked-server directory record and strip
 * any unexpected secret fields. Evaluates `allowAnyWisleUser` strictly (`=== true`).
 * @param {unknown} raw
 * @returns {CloudLinkedServer}
 */
export function normalizeLinkedServerItem(raw) {
  if (!isPlainObject(raw)) {
    throw new CloudValidationError(
      'INVALID_RESPONSE',
      'SERVER_NOT_OBJECT',
      'Linked server entry must be an object',
    );
  }
  const id = normalizeNonEmptyText(raw.id, 'server.id', 128);
  const name = normalizeNonEmptyText(raw.name, 'server.name', 80);
  const serverOrigin = validateLinkedServerOrigin(raw.serverOrigin);
  const serverId = typeof raw.serverId === 'string' && raw.serverId.trim() ? raw.serverId.trim() : null;
  const oidcProviderId = normalizeOidcProviderId(raw.oidcProviderId);
  const oidcClientId = normalizeNonEmptyText(raw.oidcClientId, 'server.oidcClientId', 128);
  const redirectUri = normalizeNonEmptyText(raw.redirectUri, 'server.redirectUri', 1024);
  return {
    id,
    name,
    serverOrigin,
    serverId,
    oidcProviderId,
    oidcClientId,
    redirectUri,
    allowAnyWisleUser: raw.allowAnyWisleUser === true,
    createdAtMs: toFiniteMs(raw.createdAtMs),
    updatedAtMs: toFiniteMs(raw.updatedAtMs),
    lastUsedAtMs: toNullableMs(raw.lastUsedAtMs),
  };
}

/**
 * Parse a one-time linked-server create/rotate-secret receipt.
 * @param {unknown} data
 * @param {string} fallbackIssuer
 * @returns {CloudLinkedServerSecretReceipt}
 */
export function parseLinkedServerSecretReceipt(data, fallbackIssuer) {
  if (!isPlainObject(data)) {
    throw new CloudValidationError(
      'INVALID_RESPONSE',
      'RECEIPT_NOT_OBJECT',
      'Linked server response must be an object',
    );
  }
  const server = normalizeLinkedServerItem(data.server);
  const oidcClientSecret = normalizeNonEmptyText(data.oidcClientSecret, 'oidcClientSecret', 512);
  const oidcEnvSnippet = normalizeMultilineSnippet(data.oidcEnvSnippet, 'oidcEnvSnippet', 8192);
  const oidcIssuer = typeof data.oidcIssuer === 'string' && data.oidcIssuer.trim()
    ? validateLinkedServerOrigin(data.oidcIssuer)
    : fallbackIssuer;
  return { server, oidcClientSecret, oidcIssuer, oidcEnvSnippet };
}

/**
 * Validate and build the PATCH body for updating a linked server.
 * @param {unknown} payload
 * @returns {Record<string, unknown>}
 */
export function buildLinkedServerUpdatePayload(payload) {
  if (!isPlainObject(payload)) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'UPDATE_PAYLOAD_NOT_OBJECT',
      'updateLinkedServer payload must be an object',
    );
  }
  /** @type {Record<string, unknown>} */
  const body = {};
  if (payload.name !== undefined) {
    body.name = normalizeNonEmptyText(payload.name, 'name', 80);
  }
  if (payload.serverId !== undefined) {
    body.serverId = payload.serverId === null
      ? null
      : (typeof payload.serverId === 'string' && payload.serverId.trim()
        ? normalizeNonEmptyText(payload.serverId, 'serverId', 128)
        : null);
  }
  if (payload.allowAnyWisleUser !== undefined) {
    if (typeof payload.allowAnyWisleUser !== 'boolean') {
      throw new CloudValidationError(
        'VALIDATION_ERROR',
        'ALLOW_ANY_NOT_BOOLEAN',
        'allowAnyWisleUser must be a boolean',
        { fieldName: 'allowAnyWisleUser' },
      );
    }
    body.allowAnyWisleUser = payload.allowAnyWisleUser;
  }
  if (Object.keys(body).length === 0) {
    throw new CloudValidationError(
      'VALIDATION_ERROR',
      'UPDATE_EMPTY',
      'updateLinkedServer requires at least one field to update',
    );
  }
  return body;
}

/** @param {unknown} value @param {number} [fallback] @returns {number} */
function toFiniteNonNeg(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, num) : fallback;
}

/** @param {unknown} value @returns {number | null} */
function toNullableTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** @param {unknown} value @param {string} fallback @returns {string} */
function pickNonEmptyStr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/** @param {unknown} raw @param {string} planId @returns {string[]} */
function normalizeAllowedMachineSizes(raw, planId) {
  if (!Array.isArray(raw)) {
    return planId === 'free' ? [] : ['s_1c2g', 'm_2c4g'];
  }
  return raw.filter((s) => typeof s === 'string' && VALID_MACHINE_SIZES.has(s));
}

/**
 * Normalize Wisle Cloud subscription summary payload identically across desktop
 * and mobile clients. Returns `null` when no subscription object is provided.
 * @param {unknown} raw
 * @returns {CloudSubscriptionSummary | null}
 */
export function normalizeSubscriptionSummary(raw) {
  if (!isPlainObject(raw)) return null;
  const rawPlan = typeof raw.planId === 'string' ? raw.planId.trim().toLowerCase() : 'free';
  const planId = VALID_PLAN_IDS.has(rawPlan) ? rawPlan : 'free';
  const defaultPlanName = planId === 'max' ? 'Max' : (planId === 'pro' ? 'Pro' : 'Free');
  const includedComputeMinutes = toFiniteNonNeg(raw.includedComputeMinutes, 0);
  const usedComputeMinutes = toFiniteNonNeg(raw.usedComputeMinutes, 0);
  const remainingComputeMinutes = raw.remainingComputeMinutes !== undefined && raw.remainingComputeMinutes !== null && raw.remainingComputeMinutes !== ''
    ? toFiniteNonNeg(raw.remainingComputeMinutes, 0)
    : Math.max(0, includedComputeMinutes - usedComputeMinutes);
  const allowedMachineSizes = normalizeAllowedMachineSizes(raw.allowedMachineSizes, planId);
  const rawDefaultSize = typeof raw.defaultMachineSize === 'string' ? raw.defaultMachineSize.trim() : '';
  const defaultMachineSize = VALID_MACHINE_SIZES.has(rawDefaultSize)
    ? rawDefaultSize
    : (allowedMachineSizes[0] || null);
  const defaultMaxCreds = planId === 'max' ? 500 : (planId === 'pro' ? 100 : 10);

  return {
    subscriptionId: typeof raw.subscriptionId === 'string' ? raw.subscriptionId : null,
    ownerUserId: typeof raw.ownerUserId === 'string' ? raw.ownerUserId : null,
    planId,
    planName: pickNonEmptyStr(raw.planName, defaultPlanName),
    status: pickNonEmptyStr(raw.status, 'active'),
    billingCycle: pickNonEmptyStr(raw.billingCycle, 'monthly'),
    source: pickNonEmptyStr(raw.source, 'default'),
    includedComputeMinutes,
    usedComputeMinutes,
    remainingComputeMinutes,
    currentPeriodStartMs: toNullableTimestamp(raw.currentPeriodStartMs),
    currentPeriodEndMs: toNullableTimestamp(raw.currentPeriodEndMs),
    activeSandboxes: toFiniteNonNeg(raw.activeSandboxes, 0),
    maxConcurrentSandboxes: toFiniteNonNeg(raw.maxConcurrentSandboxes, 0),
    allowedMachineSizes,
    defaultMachineSize,
    sandboxDiskGb: toFiniteNonNeg(raw.sandboxDiskGb, 0),
    bundleStorageGb: toFiniteNonNeg(raw.bundleStorageGb, 0),
    allowCloudSandbox: typeof raw.allowCloudSandbox === 'boolean' ? raw.allowCloudSandbox : planId !== 'free',
    allowHandoff: typeof raw.allowHandoff === 'boolean' ? raw.allowHandoff : planId !== 'free',
    allowBundleSync: typeof raw.allowBundleSync === 'boolean' ? raw.allowBundleSync : planId !== 'free',
    maxSyncedCredentials: toFiniteNonNeg(raw.maxSyncedCredentials, defaultMaxCreds),
    enforcementEnabled: raw.enforcementEnabled === true,
    paidBillingEnabled: typeof raw.paidBillingEnabled === 'boolean' ? raw.paidBillingEnabled : true,
  };
}
