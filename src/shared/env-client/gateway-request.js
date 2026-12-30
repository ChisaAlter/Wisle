'use strict';

const FORBIDDEN_URL_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'gateway_token',
  'auth',
  'auth_token',
  'authorization',
  'x-wisle-gateway-token',
]);

/**
 * Coded error for `EnvironmentRegistry` routing and RPC failures.
 */
class EnvClientError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'EnvClientError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Normalize a Harness RPC endpoint path beneath `/api/`.
 * @param {string} channel
 * @param {string} endpoint
 * @returns {string}
 */
function buildRpcSubPath(channel, endpoint) {
  if (channel !== '/api' || !/^[\w$.-]+(?:\/[\w$.-]+)*$/.test(endpoint) || endpoint.split('/').some((s) => s === '..' || s === '.')) {
    throw new EnvClientError('INVALID_ENDPOINT', 'Expected an API endpoint within this space');
  }
  return `/api/${endpoint}`;
}

const EXTRA_SESSION_FIELDS = [
  'agentId',
  'sourceSessionId',
  'preferredSessionId',
  'beforeSessionId',
  'afterSessionId',
  'rootSessionId',
  'anchorSessionId',
  'mainSessionId',
];

const EXTRA_WORKSPACE_FIELDS = [
  'beforeWorkspaceId',
  'afterWorkspaceId',
  'sourceWorkspaceId',
];

/**
 * Inspect only protocol address fields. Prompt text and tool arguments are opaque.
 * @param {unknown} payload
 */
function requestAddress(payload) {
  const root = /** @type {any} */ (payload ?? {});
  const args = root.args ?? root;
  const request = args.request ?? args._request ?? args;
  const address = request.address ?? request;
  const rows = [address, request, args, root];
  /** @param {string} field */
  function pick(field) {
    for (const value of rows) {
      const id = value?.[field];
      if (typeof id === 'string' && id.trim()) return id.trim();
    }
    return null;
  }
  /** @param {string[]} fields @param {boolean} [includeSessionIds] */
  function collect(fields, includeSessionIds = false) {
    /** @type {Set<string>} */
    const ids = new Set();
    for (const value of rows) {
      if (!value || typeof value !== 'object') continue;
      for (const field of fields) {
        const id = value[field];
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
      if (includeSessionIds && Array.isArray(value.sessionIds)) {
        for (const item of value.sessionIds) {
          if (typeof item === 'string' && item.trim()) ids.add(item.trim());
        }
      }
    }
    return [...ids];
  }
  return {
    targetKey: pick('targetKey'),
    clientSessionKey: pick('clientSessionKey'),
    sessionId: pick('sessionId') || pick('childSessionId'),
    parentSessionId: pick('parentSessionId'),
    workspaceId: pick('workspaceId'),
    extraSessionIds: collect(EXTRA_SESSION_FIELDS, true),
    extraWorkspaceIds: collect(EXTRA_WORKSPACE_FIELDS),
  };
}

/**
 * Convert an `http(s)://` origin to `ws(s)://`.
 * @param {string} origin
 * @returns {string}
 */
function toWsOrigin(origin) {
  if (origin.startsWith('https://')) return `wss://${origin.slice('https://'.length)}`;
  if (origin.startsWith('http://')) return `ws://${origin.slice('http://'.length)}`;
  return origin;
}

/**
 * Strictly resolve and scope a fileUpload URL to THIS gateway origin and targetKey.
 * Prevents exfiltrating `X-Wisle-Gateway-Token` to external origins, other targetKeys,
 * path-traversal paths, or query-string token URLs.
 * @param {string} input
 * @param {string} cleanOrigin
 * @param {string} targetKey
 * @returns {string}
 */
function resolveScopedUploadUrl(input, cleanOrigin, targetKey) {
  if (typeof input !== 'string' || !input.trim() || /[\0\r\n\\]/.test(input)) {
    throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', 'Upload URL must be a valid non-empty path or gateway URL');
  }
  const trimmed = input.trim();
  const expectedOrigin = new URL(cleanOrigin).origin;
  const targetPrefix = `/env/${encodeURIComponent(targetKey)}/`;
  const isAbsolute = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//');

  /** @type {URL} */
  let parsed;
  try {
    if (isAbsolute) {
      parsed = new URL(trimmed);
    } else {
      const sub = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
      parsed = new URL(`${cleanOrigin}/env/${encodeURIComponent(targetKey)}${sub}`);
    }
  } catch {
    throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', `Invalid upload URL: ${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', `Unsupported upload protocol: ${parsed.protocol}`);
  }
  if (parsed.origin !== expectedOrigin) {
    throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', `Cross-origin upload URL blocked: ${parsed.origin}`);
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', 'Malformed upload URL path encoding');
  }
  if (/[\0\r\n\\]/.test(decodedPath) || !parsed.pathname.startsWith(targetPrefix)) {
    throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', `Upload URL escapes targetKey "${targetKey}" scope`);
  }
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_URL_QUERY_KEYS.has(key.toLowerCase())) {
      throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', `Auth token query param "${key}" is forbidden in upload URL`);
    }
  }
  return parsed.toString();
}

/**
 * Keep upload metadata and replace stale credentials regardless of header case.
 * @param {HeadersInit | undefined} initHeaders
 * @param {string} gatewayToken
 */
function mergeGatewayHeaders(initHeaders, gatewayToken) {
  const headers = new Headers(initHeaders);
  if (gatewayToken) headers.set('X-Wisle-Gateway-Token', gatewayToken);
  return headers;
}

module.exports = { EnvClientError, buildRpcSubPath, requestAddress, toWsOrigin, resolveScopedUploadUrl, mergeGatewayHeaders };
