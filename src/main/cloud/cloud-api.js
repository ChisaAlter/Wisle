'use strict';

const crypto = require('node:crypto');
const { ACCOUNT_REMOTE_OPEN_TIMEOUT } = require('../account-remote-leases');
const { constantTimeEqual } = require('../../shared/secret');
const { createCloudError, errorMessageOf, isPlainObject, normalizeNonEmptyId, normalizeServerOrigin } = require('./crypto-envelope');
const { normalizeCredentialMetadataItem } = require('./credential-broker-helpers');
const { guardedCloudFetch, isControlOriginSsrfError } = require('./control-origin-guard');
const { parseSafeBuildCommand, runLocalBuildCommand } = require('./handoff-build-command');

const SUBSCRIPTION_BOOLEAN_KEYS = ['allowCloudSandbox', 'allowHandoff', 'allowBundleSync', 'enforcementEnabled'];
const SUBSCRIPTION_MINUTE_KEYS = ['includedComputeMinutes', 'usedComputeMinutes', 'remainingComputeMinutes'];
const SPACE_BOOLEAN_KEYS = ['sandboxMachineSizeExplicit', 'sandboxConfigAllowed'];
const ACCOUNT_PROFILE_DOMAIN_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/** @param {unknown} value @returns {string | null} */
function normalizeOptionalHubSpaceId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 256 && !/[\0\r\n]/.test(trimmed) ? trimmed : null;
}

/**
 * Normalize `/api/v1/server-info` preserving all fields and a strict boolean `capabilities.cloudSharing`.
 * @param {any} data
 */
function normalizeServerInfo(data) {
  if (!isPlainObject(data)) return data;
  const rawCaps = isPlainObject(data.capabilities) ? data.capabilities : null;
  return { ...data, capabilities: { ...(rawCaps || {}), cloudSharing: rawCaps?.cloudSharing === true } };
}

/**
 * Normalize `/api/v1/auth/me` preserving all existing fields and `accountHubSpaceId: string | null`.
 * @param {any} data
 */
function normalizeAuthMeResponse(data) {
  if (!isPlainObject(data)) return data;
  const hasTop = Object.prototype.hasOwnProperty.call(data, 'accountHubSpaceId');
  const rawHub = hasTop ? data.accountHubSpaceId : (isPlainObject(data.user) ? data.user.accountHubSpaceId : undefined);
  return { ...data, accountHubSpaceId: normalizeOptionalHubSpaceId(rawHub) };
}

/** @param {unknown} domain @returns {string} */
function normalizeAccountProfileDomain(domain) {
  if (typeof domain !== 'string') throw createCloudError('VALIDATION_ERROR', 'account-profile domain must be a string');
  const clean = domain.trim();
  if (!ACCOUNT_PROFILE_DOMAIN_RE.test(clean)) {
    throw createCloudError('VALIDATION_ERROR', `Invalid account-profile domain: ${clean || 'empty'}`);
  }
  return clean;
}

/** @param {unknown} raw @returns {string[] | undefined} */
function normalizeShareCapabilities(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw createCloudError('VALIDATION_ERROR', 'shareCapabilities must be an array of strings');
  return Array.from(new Set(raw.map((item) => normalizeNonEmptyId(item, 'shareCapability', 64))));
}

/**
 * Require all named keys to exist as strict boolean primitives.
 * @param {Record<string, any>} obj
 * @param {string[]} keys
 * @param {string} errorMessage
 */
function assertRequiredStrictBooleans(obj, keys, errorMessage) {
  for (const key of keys) {
    if (!(key in obj) || typeof obj[key] !== 'boolean') {
      throw createCloudError('INVALID_RESPONSE', errorMessage);
    }
  }
}

/**
 * Require all named keys to exist as finite numbers meeting `allowZero ? >= 0 : > 0`.
 * @param {Record<string, any>} obj
 * @param {string[]} keys
 * @param {boolean} allowZero
 * @param {string} errorMessage
 */
function assertRequiredFiniteNumbers(obj, keys, allowZero, errorMessage) {
  for (const key of keys) {
    const val = obj[key];
    const valid = (key in obj)
      && typeof val === 'number'
      && Number.isFinite(val)
      && (allowZero ? val >= 0 : val > 0);
    if (!valid) {
      throw createCloudError('INVALID_RESPONSE', errorMessage);
    }
  }
}

/**
 * Check that a value is a non-empty string with no leading or trailing whitespace.
 * @param {unknown} val
 * @returns {boolean}
 */
function isStrictUntrimmedId(val) {
  return typeof val === 'string' && val.length > 0 && val.trim() === val;
}

/**
 * Validate strict HTTP 2xx subscription redeem payload receipt.
 * @param {unknown} data
 * @returns {{ subscription: Record<string, any>, redemption: Record<string, any> }}
 */
function validateRedeemSubscriptionReceipt(data) {
  if (!isPlainObject(data) || !isPlainObject(data.subscription) || !isPlainObject(data.redemption)) {
    throw createCloudError('INVALID_RESPONSE', 'Subscription redeem response is missing subscription or redemption receipt');
  }
  const sub = data.subscription;
  const red = data.redemption;
  const subIdOk = isStrictUntrimmedId(sub.subscriptionId);
  const subPlanOk = sub.planId === 'pro' || sub.planId === 'max';
  const redIdOk = isStrictUntrimmedId(red.id);
  const redPlanOk = red.planId === sub.planId;
  const redActionOk = red.action === 'activate' || red.action === 'extend' || red.action === 'upgrade';
  if (!subIdOk || !subPlanOk || !redIdOk || !redPlanOk || !redActionOk) {
    throw createCloudError('INVALID_RESPONSE', 'Subscription redeem response has invalid subscription or redemption fields');
  }
  assertRequiredStrictBooleans(
    sub,
    SUBSCRIPTION_BOOLEAN_KEYS,
    'Subscription redeem response is missing or has invalid subscription boolean field',
  );
  assertRequiredFiniteNumbers(
    sub,
    SUBSCRIPTION_MINUTE_KEYS,
    true,
    'Subscription redeem response is missing or has invalid compute minutes field',
  );
  assertRequiredFiniteNumbers(
    red,
    ['grantedMinutes'],
    true,
    'Subscription redeem response is missing or has invalid grantedMinutes',
  );
  assertRequiredFiniteNumbers(
    red,
    ['durationDays'],
    false,
    'Subscription redeem response is missing or has invalid durationDays',
  );
  return { subscription: sub, redemption: red };
}

/**
 * Validate strict HTTP 2xx space sandbox config payload receipt.
 * @param {unknown} data
 * @param {string} spaceId
 * @returns {{ space: Record<string, any>, sandboxMachineSize: 's_1c2g' | 's_2c2g' | 'm_2c4g' }}
 */
function validateSpaceSandboxReceipt(data, spaceId) {
  if (!isPlainObject(data)) {
    throw createCloudError('INVALID_RESPONSE', 'Space sandbox config response must be an object');
  }
  if (data.space !== undefined && data.space !== null && !isPlainObject(data.space)) {
    throw createCloudError('INVALID_RESPONSE', 'Space sandbox config response has invalid space wrapper');
  }
  const space = isPlainObject(data.space) ? data.space : data;
  if (!isPlainObject(space) || typeof space.id !== 'string' || space.id !== spaceId) {
    throw createCloudError('INVALID_RESPONSE', 'Space sandbox config response is missing matching space id');
  }
  const rawSize = space.sandboxMachineSize;
  if (rawSize !== 's_1c2g' && rawSize !== 's_2c2g' && rawSize !== 'm_2c4g') {
    throw createCloudError('INVALID_RESPONSE', 'Space sandbox config response is missing valid sandboxMachineSize');
  }
  assertRequiredStrictBooleans(
    space,
    SPACE_BOOLEAN_KEYS,
    'Space sandbox config response is missing or has invalid boolean flag',
  );
  const validOwner = ('ownerUserId' in space) && (
    space.ownerUserId === null || isStrictUntrimmedId(space.ownerUserId)
  );
  if (!validOwner) {
    throw createCloudError('INVALID_RESPONSE', 'Space sandbox config response is missing or has invalid ownerUserId');
  }
  return { space, sandboxMachineSize: rawSize };
}

/**
 * Extract ETag from HTTP 412 conflict response headers or JSON body details.
 * @param {Response} response
 * @param {any} payload
 * @param {any} apiErr
 * @returns {string | null}
 */
function extractPreconditionEtag(response, payload, apiErr) {
  const hdrEtag = typeof response.headers?.get === 'function' ? response.headers.get('etag') : null;
  if (hdrEtag) return hdrEtag;
  if (typeof payload?.currentEtag === 'string' && payload.currentEtag) return payload.currentEtag;
  if (typeof apiErr?.details?.currentEtag === 'string' && apiErr.details.currentEtag) return apiErr.details.currentEtag;
  return null;
}

/**
 * Unwrap standard `{ ok, data, error }` Wisle-Cloud JSON envelopes.
 * @param {Response} response
 * @param {string} fallbackCode
 * @returns {Promise<any>}
 */
async function unwrapApiResponse(response, fallbackCode) {
  const payload = /** @type {any} */ (await response.json().catch(() => null));
  if (!response.ok || (payload && payload.ok === false)) {
    const apiErr = payload && payload.error;
    const code = apiErr && typeof apiErr.code === 'string' ? apiErr.code : fallbackCode;
    const message = apiErr && typeof apiErr.message === 'string'
      ? apiErr.message
      : `Wisle-Cloud API failed with HTTP ${response.status}`;
    const err = createCloudError(code, message);
    /** @type {any} */ (err).status = response.status;
    if (apiErr && apiErr.details !== undefined) /** @type {any} */ (err).details = apiErr.details;
    if (response.status === 412) {
      const currentEtag = extractPreconditionEtag(response, payload, apiErr);
      if (currentEtag) /** @type {any} */ (err).currentEtag = currentEtag;
    }
    throw err;
  }
  if (payload && payload.ok === true && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

/**
 * Assemble HTTP headers and JSON body for `requestJson`.
 * @param {{ headers?: Record<string, string>, accessToken?: string, rawJsonBody?: Uint8Array | string, body?: unknown }} reqOpts
 */
function buildJsonRequestInit(reqOpts) {
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json' };
  if (reqOpts.headers && typeof reqOpts.headers === 'object') {
    for (const [k, v] of Object.entries(reqOpts.headers)) {
      if (typeof v === 'string' && v.trim()) headers[k] = v.trim();
    }
  }
  if (typeof reqOpts.accessToken === 'string' && reqOpts.accessToken.trim()) {
    headers.Authorization = `Bearer ${reqOpts.accessToken.trim()}`;
  }
  /** @type {string | Uint8Array | undefined} */
  let requestBody;
  if (reqOpts.rawJsonBody instanceof Uint8Array || typeof reqOpts.rawJsonBody === 'string') {
    headers['Content-Type'] = 'application/json';
    requestBody = reqOpts.rawJsonBody;
  } else if (reqOpts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    requestBody = JSON.stringify(reqOpts.body);
  }
  return { headers, requestBody };
}

/**
 * Attach response `ETag` header onto plain-object responses when missing in JSON body.
 * @param {any} data
 * @param {Response} response
 */
function attachResponseEtag(data, response) {
  if (!isPlainObject(data)) return data;
  const hdrEtag = typeof response.headers?.get === 'function' ? response.headers.get('etag') : null;
  if (hdrEtag && !(typeof data.etag === 'string' && data.etag.trim())) {
    return { ...data, etag: hdrEtag };
  }
  return data;
}

/**
 * Create REST client bound to `fetchImpl` for Wisle-Cloud `/api/v1/*` endpoints.
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 * }} [options]
 */
function createCloudApiClient(options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const blockedControlOrigins = options.blockedControlOrigins;
  const lookupHost = options.lookupHost;

  /**
   * @param {string} serverOrigin
   * @param {string} apiPath
   * @param {{ method?: string, accessToken?: string, headers?: Record<string, string>, body?: unknown, rawJsonBody?: Uint8Array | string, fallbackCode?: string, timeoutMs?: number, signal?: AbortSignal, includeResponseEtag?: boolean }} [reqOpts]
   */
  async function requestJson(serverOrigin, apiPath, reqOpts = {}) {
    const origin = normalizeServerOrigin(serverOrigin);
    const url = new URL(apiPath, origin).toString();
    const { headers, requestBody } = buildJsonRequestInit(reqOpts);
    const timeoutMs = Number.isFinite(reqOpts.timeoutMs) && Number(reqOpts.timeoutMs) > 0 ? Number(reqOpts.timeoutMs) : 15_000;
    /** @type {Response} */
    let response;
    try {
      response = await guardedCloudFetch(url, {
        method: reqOpts.method || 'GET',
        headers,
        body: /** @type {any} */ (requestBody),
        ...(reqOpts.signal ? { signal: reqOpts.signal } : {}),
      }, { fetchImpl, blockedOrigins: blockedControlOrigins, lookupImpl: lookupHost, timeoutMs, label: 'Cloud API' });
    } catch (error) {
      if (isControlOriginSsrfError(error) || reqOpts.signal?.aborted) throw error;
      const msg = errorMessageOf(error) || `无法连接到服务器 ${origin}`;
      throw createCloudError('SERVER_UNREACHABLE', `无法连接服务器 ${origin}：${msg}`);
    }
    const data = await unwrapApiResponse(response, reqOpts.fallbackCode || 'CLOUD_API_FAILED');
    return reqOpts.includeResponseEtag ? attachResponseEtag(data, response) : data;
  }

  /** @param {string} serverOrigin */
  async function getServerInfo(serverOrigin) {
    const data = await requestJson(serverOrigin, '/api/v1/server-info', { method: 'GET', fallbackCode: 'SERVER_INFO_FAILED', timeoutMs: 5_000 });
    return normalizeServerInfo(data);
  }

  /** @param {string} serverOrigin @param {{ email: string, password: string, displayName?: string, register?: boolean }} payload */
  async function signInWithPassword(serverOrigin, payload) {
    const email = normalizeNonEmptyId(payload.email, 'email', 320);
    const password = normalizeNonEmptyId(payload.password, 'password', 512);
    if (payload.register) {
      const localPart = email.includes('@') ? email.split('@')[0] : email;
      const sanitized = localPart.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[_.-]+|[_.-]+$/g, '');
      const username = sanitized.length >= 3
        ? sanitized.slice(0, 64)
        : `wisle_${crypto.createHash('sha1').update(email).digest('hex').slice(0, 8)}`;
      const displayName = typeof payload.displayName === 'string' && payload.displayName.trim() ? payload.displayName.trim() : undefined;
      return await requestJson(serverOrigin, '/api/v1/auth/register', {
        method: 'POST', body: { username, email, password, displayName }, fallbackCode: 'AUTH_REGISTER_FAILED',
      });
    }
    return await requestJson(serverOrigin, '/api/v1/auth/login', {
      method: 'POST', body: { usernameOrEmail: email, password }, fallbackCode: 'AUTH_LOGIN_FAILED',
    });
  }

  /** @param {string} serverOrigin @param {string} accessToken */
  async function fetchCurrentUser(serverOrigin, accessToken) {
    const data = await requestJson(serverOrigin, '/api/v1/auth/me', { method: 'GET', accessToken, fallbackCode: 'AUTH_ME_FAILED' });
    return normalizeAuthMeResponse(data);
  }

  /** @param {string} serverOrigin @param {string} refreshToken @param {string} [idempotencyKey] */
  async function refreshSession(serverOrigin, refreshToken, idempotencyKey) {
    const cleanRefresh = normalizeNonEmptyId(refreshToken, 'refreshToken', 16_384);
    const extraHeaders = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? { 'Idempotency-Key': idempotencyKey.trim() } : undefined;
    return await requestJson(serverOrigin, '/api/v1/auth/oauth/token', {
      method: 'POST', headers: extraHeaders, body: { grant_type: 'refresh_token', refresh_token: cleanRefresh }, fallbackCode: 'AUTH_REFRESH_FAILED',
    });
  }

  /** @param {string} s @param {string} t @param {string | null} [r] */
  const logout = (s, t, r = null) => requestJson(s, '/api/v1/auth/logout', { method: 'POST', accessToken: t, body: r ? { refreshToken: r } : {}, fallbackCode: 'AUTH_LOGOUT_FAILED' });
  /** @param {string} s @param {string} t @param {{ deviceId?: string, spaceId?: string, name: string, platform: string, arch: string, clientVersion: string, capabilities?: string[] }} body */
  const registerDevice = (s, t, body) => requestJson(s, '/api/v1/devices/register', { method: 'POST', accessToken: t, body, fallbackCode: 'DEVICE_REGISTER_FAILED' });
  /** @param {string} s @param {string} t @param {string} [sp] */
  const listDevices = (s, t, sp) => requestJson(s, `/api/v1/devices${sp ? `?spaceId=${encodeURIComponent(sp)}` : ''}`, { method: 'GET', accessToken: t, fallbackCode: 'DEVICE_LIST_FAILED' });

  /**
   * Toggle per-device cloud sharing (`PUT /api/v1/spaces/:spaceId/devices/:deviceId/cloud-share`).
   * @param {string} serverOrigin
   * @param {string} accessToken
   * @param {string} spaceId
   * @param {string} deviceId
   * @param {{ enabled: boolean, machineId?: string | null, shareCapabilities?: string[] }} body
   * @param {{ signal?: AbortSignal }} [opts]
   */
  async function setDeviceCloudShare(serverOrigin, accessToken, spaceId, deviceId, body, opts = {}) {
    const cleanSpaceId = normalizeNonEmptyId(spaceId, 'spaceId', 256);
    const cleanDeviceId = normalizeNonEmptyId(deviceId, 'deviceId', 256);
    if (!isPlainObject(body) || typeof body.enabled !== 'boolean') {
      throw createCloudError('VALIDATION_ERROR', 'setDeviceCloudShare requires { enabled: boolean }');
    }
    const needMachineId = body.enabled === true || (body.machineId !== undefined && body.machineId !== null);
    const machineId = needMachineId ? normalizeNonEmptyId(body.machineId, 'machineId', 128) : undefined;
    const shareCapabilities = normalizeShareCapabilities(body.shareCapabilities);
    return await requestJson(
      serverOrigin,
      `/api/v1/spaces/${encodeURIComponent(cleanSpaceId)}/devices/${encodeURIComponent(cleanDeviceId)}/cloud-share`,
      {
        method: 'PUT',
        accessToken,
        body: { enabled: body.enabled, ...(machineId ? { machineId } : {}), ...(shareCapabilities ? { shareCapabilities } : {}) },
        signal: opts?.signal,
        fallbackCode: 'DEVICE_CLOUD_SHARE_FAILED',
      },
    );
  }

  /**
   * List synced credential metadata (`GET /api/v1/credentials`), preserving non-secret `envKeys: string[]`.
   * @param {string} serverOrigin
   * @param {string} accessToken
   * @param {{ spaceId?: string, signal?: AbortSignal }} [opts]
   */
  async function listCredentials(serverOrigin, accessToken, opts = {}) {
    const cleanSpaceId = typeof opts?.spaceId === 'string' && opts.spaceId.trim() ? opts.spaceId.trim() : '';
    const query = cleanSpaceId ? `?spaceId=${encodeURIComponent(cleanSpaceId)}` : '';
    const data = await requestJson(serverOrigin, `/api/v1/credentials${query}`, {
      method: 'GET', accessToken, signal: opts?.signal, fallbackCode: 'CREDENTIAL_LIST_FAILED',
    });
    const rawItems = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    const items = rawItems.map(normalizeCredentialMetadataItem);
    return { ...(isPlainObject(data) ? data : {}), items };
  }

  /**
   * Unseal a static `api_key` credential (`POST /api/v1/credentials/:id/unseal`),
   * strictly separate from metadata listing (`listCredentials`).
   * @param {string} serverOrigin
   * @param {string} accessToken
   * @param {string} credentialId
   * @param {{ spaceId?: string | null, deviceId?: string | null, signal?: AbortSignal }} [opts]
   */
  async function unsealCredential(serverOrigin, accessToken, credentialId, opts = {}) {
    const cleanId = normalizeNonEmptyId(credentialId, 'credentialId', 256);
    /** @type {Record<string, string>} */
    const body = {};
    if (typeof opts?.spaceId === 'string' && opts.spaceId.trim()) body.spaceId = normalizeNonEmptyId(opts.spaceId, 'spaceId', 256);
    if (typeof opts?.deviceId === 'string' && opts.deviceId.trim()) body.deviceId = normalizeNonEmptyId(opts.deviceId, 'deviceId', 256);
    return await requestJson(serverOrigin, `/api/v1/credentials/${encodeURIComponent(cleanId)}/unseal`, {
      method: 'POST', accessToken, body, signal: opts?.signal, fallbackCode: 'CREDENTIAL_UNSEAL_FAILED',
    });
  }

  /**
   * Fetch a Plane B companion account-profile domain (`GET /api/v1/spaces/:spaceId/account-profile/:domain`).
   * @param {string} serverOrigin
   * @param {string} accessToken
   * @param {string} spaceId
   * @param {string} domain
   * @param {{ signal?: AbortSignal }} [opts]
   */
  async function getAccountProfileDomain(serverOrigin, accessToken, spaceId, domain, opts = {}) {
    const cleanSpaceId = normalizeNonEmptyId(spaceId, 'spaceId', 256);
    const cleanDomain = normalizeAccountProfileDomain(domain);
    return await requestJson(
      serverOrigin,
      `/api/v1/spaces/${encodeURIComponent(cleanSpaceId)}/account-profile/${encodeURIComponent(cleanDomain)}`,
      { method: 'GET', accessToken, signal: opts?.signal, includeResponseEtag: true, fallbackCode: 'ACCOUNT_PROFILE_GET_FAILED' },
    );
  }

  /**
   * Upsert a Plane B companion account-profile domain (`PUT /api/v1/spaces/:spaceId/account-profile/:domain`)
   * with optional conditional `If-Match` ETag concurrency control.
   * @param {string} serverOrigin
   * @param {string} accessToken
   * @param {string} spaceId
   * @param {string} domain
   * @param {Record<string, any>} payload
   * @param {{ expectedEtag?: string | null, signal?: AbortSignal }} [opts]
   */
  async function putAccountProfileDomain(serverOrigin, accessToken, spaceId, domain, payload, opts = {}) {
    const cleanSpaceId = normalizeNonEmptyId(spaceId, 'spaceId', 256);
    const cleanDomain = normalizeAccountProfileDomain(domain);
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'putAccountProfileDomain payload must be a plain object');
    }
    const expectedEtag = typeof opts?.expectedEtag === 'string' && opts.expectedEtag.trim() ? opts.expectedEtag.trim() : '';
    const headers = expectedEtag ? { 'If-Match': expectedEtag } : undefined;
    return await requestJson(
      serverOrigin,
      `/api/v1/spaces/${encodeURIComponent(cleanSpaceId)}/account-profile/${encodeURIComponent(cleanDomain)}`,
      { method: 'PUT', accessToken, headers, body: payload, signal: opts?.signal, includeResponseEtag: true, fallbackCode: 'ACCOUNT_PROFILE_PUT_FAILED' },
    );
  }

  /** @param {{serverOrigin: string, accessToken: string}} session @param {string} [deviceId] @param {Record<string, string>} [body] */
  function accountRemote({ serverOrigin, accessToken }, deviceId, body) {
    const prefix = deviceId ? '/api/v1/devices/' + encodeURIComponent(deviceId) : '/api/v1/devices';
    return requestJson(serverOrigin, prefix + '/account-remote', {
      accessToken, method: deviceId ? 'POST' : 'GET', body,
      timeoutMs: body?.action === 'open' ? ACCOUNT_REMOTE_OPEN_TIMEOUT : 12_000,
    });
  }
  /** @param {{serverOrigin: string, accessToken: string}} s */
  const accountRemoteAccess = (s) => requestJson(s.serverOrigin, '/api/v1/devices/account-remote/access', { method: 'GET', accessToken: s.accessToken, fallbackCode: 'ACCOUNT_REMOTE_ACCESS_FAILED' });
  /** @param {{serverOrigin: string, accessToken: string}} s @param {Record<string, any>} [body] */
  const createAccountRemoteInvitation = (s, body = {}) => requestJson(s.serverOrigin, '/api/v1/devices/account-remote/invitations', { method: 'POST', accessToken: s.accessToken, body, fallbackCode: 'ACCOUNT_REMOTE_INVITE_CREATE_FAILED' });
  /** @param {{serverOrigin: string, accessToken: string}} s @param {string} id */
  const revokeAccountRemoteInvitation = (s, id) => requestJson(s.serverOrigin, `/api/v1/devices/account-remote/invitations/${encodeURIComponent(normalizeNonEmptyId(id, 'invitationId', 256))}`, { method: 'DELETE', accessToken: s.accessToken, fallbackCode: 'ACCOUNT_REMOTE_INVITE_REVOKE_FAILED' });
  /** @param {{serverOrigin: string, accessToken: string}} s @param {{ code: string }} body */
  const acceptAccountRemoteInvitation = (s, body) => requestJson(s.serverOrigin, '/api/v1/devices/account-remote/invitations/accept', { method: 'POST', accessToken: s.accessToken, body, fallbackCode: 'ACCOUNT_REMOTE_INVITE_ACCEPT_FAILED' });
  /** @param {{serverOrigin: string, accessToken: string}} s @param {string} id */
  const revokeAccountRemoteGrant = (s, id) => requestJson(s.serverOrigin, `/api/v1/devices/account-remote/grants/${encodeURIComponent(normalizeNonEmptyId(id, 'grantId', 256))}`, { method: 'DELETE', accessToken: s.accessToken, fallbackCode: 'ACCOUNT_REMOTE_GRANT_REVOKE_FAILED' });

  /** @param {string} s @param {string} t @param {string} d @param {string} [reason] */
  const revokeDevice = (s, t, d, reason) => requestJson(s, `/api/v1/devices/${encodeURIComponent(d)}/revoke`, { method: 'POST', accessToken: t, body: reason ? { reason } : {}, fallbackCode: 'DEVICE_REVOKE_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {Record<string, any>} body */
  const createStandingGrantRemote = (s, t, sp, body) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/standing-grants`, { method: 'POST', accessToken: t, body, fallbackCode: 'STANDING_GRANT_SYNC_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {string} g */
  const revokeStandingGrantRemote = (s, t, sp, g) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/standing-grants/${encodeURIComponent(g)}`, { method: 'DELETE', accessToken: t, fallbackCode: 'STANDING_GRANT_REVOKE_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {Record<string, any>} body */
  const uploadHandoff = (s, t, sp, body) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/handoffs`, { method: 'POST', accessToken: t, body, fallbackCode: 'HANDOFF_UPLOAD_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {string} snap */
  const fetchHandoff = (s, t, sp, snap) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/handoffs/${encodeURIComponent(snap)}`, { method: 'GET', accessToken: t, fallbackCode: 'HANDOFF_FETCH_FAILED' });

  /** List configured external OAuth/OIDC providers (`GET /api/v1/auth/providers`). @param {string} serverOrigin */
  async function listAuthProviders(serverOrigin) {
    const origin = normalizeServerOrigin(serverOrigin);
    const url = new URL('/api/v1/auth/providers', origin).toString();
    const response = await guardedCloudFetch(url, { method: 'GET', headers: { Accept: 'application/json' } }, {
      fetchImpl, blockedOrigins: blockedControlOrigins, lookupImpl: lookupHost, timeoutMs: 15_000, label: 'Cloud Auth Providers',
    });
    return response.status === 404 ? { providers: [] } : await unwrapApiResponse(response, 'AUTH_PROVIDERS_FAILED');
  }

  /** @param {string} s @param {string} t @param {{ spaceId?: string }} [opts] */
  const getBillingAccount = (s, t, opts = {}) => requestJson(s, `/api/v1/billing/account${typeof opts?.spaceId === 'string' && opts.spaceId.trim() ? `?spaceId=${encodeURIComponent(opts.spaceId.trim())}` : ''}`, { method: 'GET', accessToken: t, fallbackCode: 'BILLING_ACCOUNT_FAILED' });

  /** @param {string} serverOrigin @param {string} accessToken @param {{ spaceId?: string, limit?: number, offset?: number, kind?: string }} [opts] */
  async function listBillingLedger(serverOrigin, accessToken, opts = {}) {
    const params = new URLSearchParams();
    if (typeof opts?.spaceId === 'string' && opts.spaceId.trim()) params.set('spaceId', opts.spaceId.trim());
    if (Number.isInteger(opts?.limit) && Number(opts.limit) > 0) params.set('limit', String(opts.limit));
    if (Number.isInteger(opts?.offset) && Number(opts.offset) >= 0) params.set('offset', String(opts.offset));
    if (typeof opts?.kind === 'string' && opts.kind.trim()) params.set('kind', opts.kind.trim());
    const qs = params.toString();
    return await requestJson(serverOrigin, `/api/v1/billing/ledger${qs ? `?${qs}` : ''}`, { method: 'GET', accessToken, fallbackCode: 'BILLING_LEDGER_FAILED' });
  }

  /** @param {string} s @param {string} t @param {{ spaceId?: string }} [opts] */
  const getBillingSubscription = (s, t, opts = {}) => requestJson(s, `/api/v1/billing/subscription${typeof opts?.spaceId === 'string' && opts.spaceId.trim() ? `?spaceId=${encodeURIComponent(opts.spaceId.trim())}` : ''}`, { method: 'GET', accessToken: t, fallbackCode: 'BILLING_SUBSCRIPTION_FAILED' });

  /** @param {string} s @param {string} t @param {{ code: string, spaceId?: string }} body */
  async function redeemSubscriptionCode(s, t, body) {
    const data = await requestJson(s, '/api/v1/billing/redeem', { method: 'POST', accessToken: t, body, fallbackCode: 'SUBSCRIPTION_REDEEM_FAILED' });
    validateRedeemSubscriptionReceipt(data);
    return data;
  }

  /** @param {string} s @param {string} t @param {string} sp @param {{ machineSize: 's_1c2g' | 's_2c2g' | 'm_2c4g' }} body */
  async function setSpaceSandboxConfig(s, t, sp, body) {
    const data = await requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/sandbox-config`, { method: 'PATCH', accessToken: t, body, fallbackCode: 'SPACE_SANDBOX_CONFIG_FAILED' });
    validateSpaceSandboxReceipt(data, sp);
    return data;
  }

  /** @param {string} s @param {string} t @param {string} sp @param {Record<string, any> | Uint8Array} payload */
  const importSessionBundle = (s, t, sp, payload) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/sessions/import`, {
    method: 'POST', accessToken: t, ...(payload instanceof Uint8Array ? { rawJsonBody: payload } : { body: payload }), fallbackCode: 'SESSION_BUNDLE_IMPORT_FAILED',
  });
  /** @param {string} s @param {string} t @param {string} sp @param {string} sid @param {Record<string, any>} [body] */
  const exportSessionBundle = (s, t, sp, sid, body = {}) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/sessions/${encodeURIComponent(sid)}/export`, { method: 'POST', accessToken: t, body, fallbackCode: 'SESSION_BUNDLE_EXPORT_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {string} bid */
  const fetchSessionBundle = (s, t, sp, bid) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/bundles/${encodeURIComponent(bid)}`, { method: 'GET', accessToken: t, fallbackCode: 'SESSION_BUNDLE_FETCH_FAILED' });

  /** @param {string} s @param {string} t @param {string} sp @param {string} sid @param {Record<string, any>} [body] */
  const exportActiveSessionBundle = (s, t, sp, sid, body = {}) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/sessions/${encodeURIComponent(sid)}/export-active`, { method: 'POST', accessToken: t, body, fallbackCode: 'SESSION_ACTIVE_EXPORT_FAILED', timeoutMs: 60_000 });
  /** @param {string} s @param {string} t @param {string} sp @param {Record<string, any>} body */
  const createOrReplaySwitch = (s, t, sp, body) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches`, { method: 'POST', accessToken: t, body, fallbackCode: 'EXECUTION_SWITCH_CREATE_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {string} op */
  const getSwitchOperation = (s, t, sp, op) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches/${encodeURIComponent(op)}`, { method: 'GET', accessToken: t, fallbackCode: 'EXECUTION_SWITCH_GET_FAILED' });
  /** @param {string} s @param {string} t @param {string} sp @param {Record<string, any>} [opts] */
  function listSwitchOperations(s, t, sp, opts = {}) {
    const p = new URLSearchParams();
    for (const k of ['state', 'resourceKind', 'resourceId']) { if (typeof opts[k] === 'string' && opts[k].trim()) p.set(k, opts[k].trim()); }
    if (opts.pendingOnly === true) p.set('pendingOnly', 'true');
    if (Number.isInteger(opts.limit) && Number(opts.limit) > 0) p.set('limit', String(opts.limit));
    const qs = p.toString();
    return requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches${qs ? `?${qs}` : ''}`, { method: 'GET', accessToken: t, fallbackCode: 'EXECUTION_SWITCH_LIST_FAILED' });
  }
  /** @param {string} s @param {string} t @param {string} sp @param {string} op @param {Record<string, any>} body */
  const sealSwitchOperation = (s, t, sp, op, body) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches/${encodeURIComponent(op)}/seal`, { method: 'POST', accessToken: t, body, fallbackCode: 'EXECUTION_SWITCH_SEAL_FAILED', timeoutMs: 30_000 });
  /** @param {string} s @param {string} t @param {string} sp @param {string} op @param {Record<string, any>} body */
  const prepareSwitchOperation = (s, t, sp, op, body) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches/${encodeURIComponent(op)}/prepare`, { method: 'POST', accessToken: t, body, fallbackCode: 'EXECUTION_SWITCH_PREPARE_FAILED', timeoutMs: 60_000 });
  /** @param {string} s @param {string} t @param {string} sp @param {string} op @param {Record<string, any>} body */
  const commitSwitchOperation = (s, t, sp, op, body) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches/${encodeURIComponent(op)}/commit`, { method: 'POST', accessToken: t, body, fallbackCode: 'EXECUTION_SWITCH_COMMIT_FAILED', timeoutMs: 30_000 });
  /** @param {string} s @param {string} t @param {string} sp @param {string} op @param {Record<string, any>} [body] */
  const abortSwitchOperation = (s, t, sp, op, body = {}) => requestJson(s, `/api/v1/spaces/${encodeURIComponent(sp)}/switches/${encodeURIComponent(op)}/abort`, { method: 'POST', accessToken: t, body, fallbackCode: 'EXECUTION_SWITCH_ABORT_FAILED' });

  /** @param {{serverOrigin: string, accessToken: string}} session @param {string} spaceId */
  function getSpaceRuntime({ serverOrigin, accessToken }, spaceId) {
    return requestJson(serverOrigin, '/api/v1/spaces/' + encodeURIComponent(spaceId) + '/runtime/status', { accessToken });
  }

  /** @param {{serverOrigin: string, accessToken: string}} session @param {string} spaceId @param {unknown} body */
  function dispatchSpaceWorker({ serverOrigin, accessToken }, spaceId, body) {
    return requestJson(serverOrigin, '/spaces/' + encodeURIComponent(spaceId) + '/api/wisle.worker', { method: 'POST', accessToken, body });
  }

  return {
    getSpaceRuntime, dispatchSpaceWorker,
    getServerInfo,
    signInWithPassword,
    fetchCurrentUser,
    getMe: fetchCurrentUser,
    refreshSession,
    logout,
    registerDevice,
    setDeviceCloudShare,
    listCredentials,
    unsealCredential,
    getAccountProfileDomain,
    putAccountProfileDomain,
    accountRemote,
    accountRemoteAccess,
    createAccountRemoteInvitation,
    revokeAccountRemoteInvitation,
    acceptAccountRemoteInvitation,
    revokeAccountRemoteGrant,
    listDevices,
    revokeDevice,
    createStandingGrantRemote,
    revokeStandingGrantRemote,
    uploadHandoff,
    fetchHandoff,
    listAuthProviders,
    getBillingAccount,
    getBillingSubscription,
    redeemSubscriptionCode,
    setSpaceSandboxConfig,
    listBillingLedger,
    importSessionBundle,
    exportSessionBundle,
    exportActiveSessionBundle,
    fetchSessionBundle,
    createOrReplaySwitch,
    getSwitchOperation,
    listSwitchOperations,
    sealSwitchOperation,
    prepareSwitchOperation,
    commitSwitchOperation,
    abortSwitchOperation,
  };
}

/**
 * Extract optional string property cleanly from a plain object.
 * @param {Record<string, any>} obj
 * @param {string} key
 * @returns {string | undefined}
 */
function optionalStr(obj, key) {
  return typeof obj[key] === 'string' ? obj[key] : undefined;
}

/**
 * Decode JSON `wisle-git-pack-v1` envelope stored in `patchPayload`.
 * Verifies outer `stageHandoff` canonical SHA-256 when present and returns inner
 * Git packfile SHA-256 (`envelope.bundleSha256`) for `restoreToWorktree`.
 * @param {Record<string, any>} remoteSnapshot
 * @param {string} trimmed
 */
function decodeJsonPatchPayload(remoteSnapshot, trimmed) {
  if (typeof remoteSnapshot.bundleSha256 === 'string' && typeof remoteSnapshot.baseCommitSha === 'string') {
    const canonicalOuter = JSON.stringify({
      baseCommitSha: remoteSnapshot.baseCommitSha,
      patchPayload: remoteSnapshot.patchPayload ?? trimmed,
      untrackedFiles: Array.isArray(remoteSnapshot.untrackedFiles) ? remoteSnapshot.untrackedFiles : [],
    });
    const computedOuter = crypto.createHash('sha256').update(canonicalOuter, 'utf8').digest('hex');
    if (!constantTimeEqual(computedOuter, remoteSnapshot.bundleSha256)) {
      throw createCloudError('HANDOFF_DIGEST_MISMATCH', 'Staged handoff canonical bundleSha256 mismatch');
    }
  }
  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    throw createCloudError('HANDOFF_PAYLOAD_INVALID', 'Malformed JSON handoff pack envelope');
  }
  if (!isPlainObject(envelope) || typeof envelope.packBase64 !== 'string') {
    throw createCloudError('HANDOFF_PAYLOAD_INVALID', 'Handoff envelope missing packBase64');
  }
  return {
    packBuffer: Buffer.from(envelope.packBase64, 'base64'),
    bundleSha256: optionalStr(envelope, 'bundleSha256') ?? optionalStr(remoteSnapshot, 'bundleSha256'),
    snapshotCommitSha: optionalStr(envelope, 'snapshotCommitSha'),
    refName: optionalStr(envelope, 'refName'),
    expectedBaseSha: optionalStr(envelope, 'baseSha') ?? null,
    expectedFingerprint: envelope.fingerprint,
  };
}

/**
 * Decode packed handoff payload downloaded from Wisle-Cloud into `restoreToWorktree` inputs.
 * Supports both JSON envelope (`format: 'wisle-git-pack-v1'`) stored in `patchPayload`
 * and direct `packBase64` fields.
 * @param {Record<string, any>} remoteSnapshot
 * @returns {{
 *   packBuffer: Buffer,
 *   bundleSha256?: string,
 *   snapshotCommitSha?: string,
 *   refName?: string,
 *   expectedBaseSha?: string | null,
 *   expectedFingerprint?: any,
 * }}
 */
function decodeRemoteHandoffPayload(remoteSnapshot) {
  if (!isPlainObject(remoteSnapshot)) {
    throw createCloudError('HANDOFF_PAYLOAD_INVALID', 'Remote handoff snapshot must be an object');
  }
  if (typeof remoteSnapshot.packBase64 === 'string' && remoteSnapshot.packBase64.trim()) {
    return {
      packBuffer: Buffer.from(remoteSnapshot.packBase64.trim(), 'base64'),
      bundleSha256: optionalStr(remoteSnapshot, 'bundleSha256'),
      snapshotCommitSha: optionalStr(remoteSnapshot, 'snapshotCommitSha'),
      refName: optionalStr(remoteSnapshot, 'refName'),
      expectedBaseSha: optionalStr(remoteSnapshot, 'baseCommitSha') ?? null,
      expectedFingerprint: remoteSnapshot.fingerprint,
    };
  }
  const patch = optionalStr(remoteSnapshot, 'patchPayload')?.trim() || '';
  if (!patch) {
    throw createCloudError('HANDOFF_PAYLOAD_INVALID', 'Remote handoff does not contain packfile payload');
  }
  if (patch.startsWith('{')) {
    return decodeJsonPatchPayload(remoteSnapshot, patch);
  }
  return {
    packBuffer: Buffer.from(patch, 'base64'),
    bundleSha256: optionalStr(remoteSnapshot, 'bundleSha256'),
    snapshotCommitSha: optionalStr(remoteSnapshot, 'snapshotCommitSha'),
    refName: optionalStr(remoteSnapshot, 'refName'),
    expectedBaseSha: optionalStr(remoteSnapshot, 'baseCommitSha') ?? null,
  };
}

module.exports = {
  createCloudApiClient,
  decodeRemoteHandoffPayload,
  parseSafeBuildCommand,
  runLocalBuildCommand,
  unwrapApiResponse,
  validateRedeemSubscriptionReceipt,
  validateSpaceSandboxReceipt,
};
