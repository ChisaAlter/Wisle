'use strict';

const dns = require('node:dns');
const net = require('node:net');
const { constantTimeEqual } = require('../shared/secret');
const { createCloudError } = require('./crypto-envelope');

const CONTROL_ORIGINS_SYM = Symbol.for('wisle.controlOrigins');
const CONTROL_SECRETS_SYM = Symbol.for('wisle.controlSecrets');

/** Dedicated internal control-bridge scope isolated from third-party plugins and sensitive desktop routes. */
const CAPTAIN_CLOUD_CONTROL_SCOPE = 'captain-cloud-control';
const CAPTAIN_CLOUD_CONTROL_ROUTES = Object.freeze([
  'POST /desktop/cloud-machines',
  'POST /desktop/cloud-device-rpc',
  'POST /desktop/cloud-space-session',
  'POST /desktop/cloud-workspace-move',
  'POST /desktop/cloud-billing',
  'POST /desktop/decision-ledger',
]);
const CAPTAIN_CLOUD_CONTROL_ROUTE_SET = new Set(CAPTAIN_CLOUD_CONTROL_ROUTES);
const INTERNAL_CONTROL_SCOPES = Object.freeze({
  [CAPTAIN_CLOUD_CONTROL_SCOPE]: Object.freeze({
    scope: CAPTAIN_CLOUD_CONTROL_SCOPE,
    routes: CAPTAIN_CLOUD_CONTROL_ROUTES,
    isolatedFromThirdParty: true,
  }),
});

/** @param {string} method @param {string} pathname @returns {boolean} */
function isCaptainCloudControlRoute(method, pathname) {
  return CAPTAIN_CLOUD_CONTROL_ROUTE_SET.has(`${String(method || '').toUpperCase()} ${String(pathname || '')}`);
}

/** @param {unknown} scope @returns {boolean} */
function isInternalControlScope(scope) {
  return typeof scope === 'string' && Object.prototype.hasOwnProperty.call(INTERNAL_CONTROL_SCOPES, scope);
}

/** @returns {string[]} */
function listRegisteredInternalScopes() {
  return Object.keys(INTERNAL_CONTROL_SCOPES);
}

const CONTROL_SECRET_ENV_KEYS = new Set([
  'DSH_DESKTOP_INSTALL_TOKEN',
  'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN',
  'DSH_CLOUD_PLACEMENT_HANDSHAKE',
  'DSH_CAPTAIN_CONTROL_TOKEN',
  'DSH_DESKTOP_PLUGIN_TOKEN',
  'DSHD_TASK_CONTROL_TOKEN',
  'DSHD_PLATFORM_TOKEN',
  'WISLE_CLOUD_PROXY_TOKEN',
  'WISLE_PROXY_TOKEN',
  'WISLE_CONTROL_TOKEN',
]);

const CONTROL_SECRET_KEY_RE = /^(?:DSH_CAPTAIN_|DSH_DESKTOP_INSTALL_|DSH_DESKTOP_PLUGIN_|DSHD_TASK_CONTROL_|DSHD_PLATFORM_|WISLE_CONTROL_).*(?:TOKEN|SECRET)$/i;
const CONTROL_TOKEN_VALUE_PREFIXES = ['dsh_capt_', 'dsh_plug_'];

/** @returns {Set<string>} */
function originRegistry() {
  const g = /** @type {any} */ (globalThis);
  if (!(g[CONTROL_ORIGINS_SYM] instanceof Set)) {
    g[CONTROL_ORIGINS_SYM] = new Set();
  }
  return g[CONTROL_ORIGINS_SYM];
}

/** @returns {Set<string>} */
function secretRegistry() {
  const g = /** @type {any} */ (globalThis);
  if (!(g[CONTROL_SECRETS_SYM] instanceof Set)) {
    g[CONTROL_SECRETS_SYM] = new Set();
  }
  return g[CONTROL_SECRETS_SYM];
}

/** @param {unknown} origin */
function registerControlOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim()) return;
  originRegistry().add(origin.trim());
}

/** @param {unknown} origin */
function unregisterControlOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim()) return;
  originRegistry().delete(origin.trim());
}

/** @returns {string[]} */
function getRegisteredControlOrigins() {
  return Array.from(originRegistry());
}

/** @param {unknown} secret */
function registerControlSecret(secret) {
  if (typeof secret !== 'string' || !secret.trim()) return;
  secretRegistry().add(secret.trim());
}

/** @param {unknown} secret */
function unregisterControlSecret(secret) {
  if (typeof secret !== 'string' || !secret.trim()) return;
  secretRegistry().delete(secret.trim());
}

/** @returns {string[]} */
function getRegisteredControlSecrets() {
  return Array.from(secretRegistry());
}

/**
 * Strip control-bridge secret environment variables and any env entry matching
 * active control tokens so worker/tool child processes can never inherit them.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | null | undefined} baseEnv
 * @param {string[]} [extraSecrets]
 * @returns {NodeJS.ProcessEnv}
 */
function stripControlBridgeSecretsFromEnv(baseEnv, extraSecrets = []) {
  /** @type {NodeJS.ProcessEnv} */
  const env = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : { ...process.env };
  const activeSecrets = [
    ...getRegisteredControlSecrets(),
    ...(Array.isArray(extraSecrets) ? extraSecrets.filter((s) => typeof s === 'string' && s.length > 0) : []),
  ];
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (CONTROL_SECRET_ENV_KEYS.has(upper) || CONTROL_SECRET_KEY_RE.test(key)) {
      delete env[key];
      continue;
    }
    const val = env[key];
    if (typeof val !== 'string' || !val) continue;
    if (CONTROL_TOKEN_VALUE_PREFIXES.some((prefix) => val.startsWith(prefix))) {
      delete env[key];
      continue;
    }
    if (activeSecrets.some((secret) => constantTimeEqual(val, secret))) {
      delete env[key];
    }
  }
  return env;
}

/** @param {unknown} rawHost @returns {string} */
function stripHostDecorators(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%[^/\s]*$/, '')
    .replace(/\.+$/, '');
}

/**
 * Parse an IPv4 dotted-quad into 4 octets `[a,b,c,d]`, or null if invalid.
 * @param {string} ip
 * @returns {number[] | null}
 */
function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

/**
 * Parse a single IPv6 half (before or after `::`) into uint16 groups.
 * @param {string} side
 * @returns {number[] | null}
 */
function parseIpv6Side(side) {
  if (!side) return [];
  const rawParts = side.split(':');
  /** @type {number[]} */
  const groups = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (i === rawParts.length - 1 && part.includes('.')) {
      const v4 = parseIpv4Octets(part);
      if (!v4) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

/**
 * Expand an IPv6 address (including `::` shorthand and embedded IPv4) into 8 uint16 words.
 * @param {string} raw
 * @returns {number[] | null}
 */
function parseIpv6Groups(raw) {
  if (!raw || !raw.includes(':')) return null;
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const left = parseIpv6Side(halves[0]);
  const right = halves.length === 2 ? parseIpv6Side(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

/**
 * Normalize non-canonical IPv4/IPv6 literals via WHATWG URL parser (e.g. `127.1`, `0x7f000001`, `2130706433`).
 * @param {string} raw
 * @returns {string}
 */
function canonicalizeHostLiteral(raw) {
  const cleaned = stripHostDecorators(raw);
  if (!cleaned) return '';
  try {
    const bracketed = cleaned.includes(':') ? `[${cleaned}]` : cleaned;
    return stripHostDecorators(new URL(`http://${bracketed}/`).hostname);
  } catch {
    return cleaned;
  }
}

/** @param {number[]} v6 @returns {boolean} */
function isLoopbackOrUnspecifiedIpv6Groups(v6) {
  const zeroPrefix5 = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
  if (!zeroPrefix5) return false;
  if (v6[5] === 0 && v6[6] === 0) return v6[7] === 0 || v6[7] === 1;
  if (v6[5] === 0xffff || v6[5] === 0) {
    if ((v6[6] >> 8) === 127) return true;
    return v6[5] === 0xffff && v6[6] === 0 && v6[7] === 0;
  }
  return false;
}

/**
 * True when `rawHost` is `localhost`, `*.localhost`, IPv4 `127.0.0.0/8`, `0.0.0.0`,
 * IPv6 `::1`, `::`, or IPv4-mapped/compatible `::ffff:127.0.0.0/104` / `::ffff:0.0.0.0`.
 * @param {unknown} rawHost
 * @returns {boolean}
 */
function isLoopbackOrUnspecifiedAddress(rawHost) {
  const cleaned = canonicalizeHostLiteral(String(rawHost || ''));
  if (!cleaned) return false;
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return true;

  const v4 = parseIpv4Octets(cleaned);
  if (v4) {
    return v4[0] === 127 || v4.every((octet) => octet === 0);
  }
  const v6 = parseIpv6Groups(cleaned);
  return v6 ? isLoopbackOrUnspecifiedIpv6Groups(v6) : false;
}

/**
 * Parse a control origin string (`http://127.0.0.1:4321` or `127.0.0.1:4321`) into `{ origin, host, port, isLoopback }`.
 * @param {unknown} candidate
 * @returns {{ origin: string, host: string, port: number, isLoopback: boolean } | null}
 */
function parseControlOriginEntry(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const trimmed = candidate.trim();
  let parsed;
  try {
    parsed = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  const portNum = parsed.port
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  const host = canonicalizeHostLiteral(parsed.hostname);
  if (!host) return null;
  return {
    origin: trimmed,
    host,
    port: portNum,
    isLoopback: isLoopbackOrUnspecifiedAddress(host),
  };
}

/**
 * Collect all blocked control-plane targets from the global registry and caller-provided origins.
 * @param {string[] | (() => string[]) | undefined} [extraOrigins]
 * @returns {Array<{ origin: string, host: string, port: number, isLoopback: boolean }>}
 */
function collectBlockedControlTargets(extraOrigins) {
  const rawList = [...getRegisteredControlOrigins()];
  const supplied = typeof extraOrigins === 'function' ? extraOrigins() : extraOrigins;
  if (Array.isArray(supplied)) {
    for (const item of supplied) {
      if (typeof item === 'string' && item.trim()) rawList.push(item.trim());
    }
  }
  const seen = new Set();
  /** @type {Array<{ origin: string, host: string, port: number, isLoopback: boolean }>} */
  const out = [];
  for (const item of rawList) {
    const parsed = parseControlOriginEntry(item);
    if (!parsed) continue;
    const key = `${parsed.host}:${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

/**
 * Normalize DNS lookup output from `dns.promises.lookup` or custom test resolver.
 * @param {unknown} raw
 * @returns {string[]}
 */
function extractResolvedAddresses(raw) {
  if (typeof raw === 'string' && raw.trim()) return [canonicalizeHostLiteral(raw)];
  if (Array.isArray(raw)) {
    /** @type {string[]} */
    const out = [];
    for (const entry of raw) {
      if (typeof entry === 'string' && entry.trim()) out.push(canonicalizeHostLiteral(entry));
      else if (entry && typeof entry === 'object' && typeof (/** @type {any} */ (entry)).address === 'string') {
        out.push(canonicalizeHostLiteral((/** @type {any} */ (entry)).address));
      }
    }
    return Array.from(new Set(out.filter(Boolean)));
  }
  if (raw && typeof raw === 'object' && typeof (/** @type {any} */ (raw)).address === 'string') {
    const addr = canonicalizeHostLiteral((/** @type {any} */ (raw)).address);
    return addr ? [addr] : [];
  }
  return [];
}

/**
 * Resolve a target host into concrete IP addresses for post-resolution SSRF validation.
 * @param {string} rawHost
 * @param {((host: string, opts?: any) => Promise<any>) | undefined} [lookupImpl]
 * @returns {Promise<{ addresses: string[], canonicalHost: string, lookupError?: unknown }>}
 */
async function resolveTargetHostAddresses(rawHost, lookupImpl) {
  const canonicalHost = canonicalizeHostLiteral(rawHost);
  if (!canonicalHost) return { addresses: [], canonicalHost: '' };
  if (net.isIP(canonicalHost) > 0) {
    return { addresses: [canonicalHost], canonicalHost };
  }
  if (canonicalHost === 'localhost' || canonicalHost.endsWith('.localhost')) {
    return { addresses: ['127.0.0.1', '::1'], canonicalHost };
  }
  const resolver = typeof lookupImpl === 'function'
    ? lookupImpl
    : (/** @type {string} */ host, /** @type {any} */ opts) => dns.promises.lookup(host, opts);
  try {
    const raw = await resolver(canonicalHost, { all: true, verbatim: true });
    return { addresses: extractResolvedAddresses(raw), canonicalHost };
  } catch (error) {
    return { addresses: [], canonicalHost, lookupError: error };
  }
}

/**
 * Check whether a target host+port (both raw and post-DNS-resolution IP addresses)
 * hits any blocked desktop control-plane origin.
 * @param {{
 *   targetHost: string,
 *   targetPort: number,
 *   blockedOrigins?: string[] | (() => string[]),
 *   lookupImpl?: (host: string, opts?: any) => Promise<any>,
 * }} params
 * @returns {Promise<{ blocked: boolean, reason?: string, matchedOrigin?: string, resolvedAddress?: string, resolvedAddresses: string[] }>}
 */
async function checkTargetAgainstControlOrigins(params) {
  const targetPort = Number(params?.targetPort);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return { blocked: false, resolvedAddresses: [] };
  }
  const blockedTargets = collectBlockedControlTargets(params?.blockedOrigins)
    .filter((entry) => entry.port === targetPort);
  if (blockedTargets.length === 0) {
    return { blocked: false, resolvedAddresses: [] };
  }

  const canonicalHost = canonicalizeHostLiteral(params?.targetHost || '127.0.0.1');
  const anyBlockedLoopback = blockedTargets.find((entry) => entry.isLoopback);

  if (isLoopbackOrUnspecifiedAddress(canonicalHost) && anyBlockedLoopback) {
    return {
      blocked: true,
      reason: `Target ${canonicalHost}:${targetPort} hits blocked loopback control origin (${anyBlockedLoopback.origin})`,
      matchedOrigin: anyBlockedLoopback.origin,
      resolvedAddress: canonicalHost,
      resolvedAddresses: [canonicalHost],
    };
  }
  const directMatch = blockedTargets.find((entry) => entry.host === canonicalHost);
  if (directMatch) {
    return {
      blocked: true,
      reason: `Target ${canonicalHost}:${targetPort} hits blocked control origin (${directMatch.origin})`,
      matchedOrigin: directMatch.origin,
      resolvedAddress: canonicalHost,
      resolvedAddresses: [canonicalHost],
    };
  }

  const resolved = await resolveTargetHostAddresses(canonicalHost, params?.lookupImpl);
  if (resolved.addresses.length === 0) {
    return {
      blocked: true,
      reason: `DNS resolution failed or returned no IP for control-plane port ${canonicalHost}:${targetPort} (fail-closed)`,
      matchedOrigin: blockedTargets[0].origin,
      resolvedAddresses: [],
    };
  }
  for (const addr of resolved.addresses) {
    if (isLoopbackOrUnspecifiedAddress(addr) && anyBlockedLoopback) {
      return {
        blocked: true,
        reason: `Resolved IP ${addr} for ${canonicalHost}:${targetPort} hits blocked loopback control origin (${anyBlockedLoopback.origin})`,
        matchedOrigin: anyBlockedLoopback.origin,
        resolvedAddress: addr,
        resolvedAddresses: resolved.addresses,
      };
    }
    const ipMatch = blockedTargets.find((entry) => entry.host === addr);
    if (ipMatch) {
      return {
        blocked: true,
        reason: `Resolved IP ${addr} for ${canonicalHost}:${targetPort} hits blocked control origin (${ipMatch.origin})`,
        matchedOrigin: ipMatch.origin,
        resolvedAddress: addr,
        resolvedAddresses: resolved.addresses,
      };
    }
  }
  return { blocked: false, resolvedAddresses: resolved.addresses };
}

/**
 * Assert that a target host+port does not resolve to any blocked control-plane origin.
 * Throws `SSRF_CONTROL_ORIGIN_BLOCKED` on match.
 * @param {{
 *   targetHost: string,
 *   targetPort: number,
 *   blockedOrigins?: string[] | (() => string[]),
 *   lookupImpl?: (host: string, opts?: any) => Promise<any>,
 * }} params
 */
async function assertTargetNotBlockedControlOrigin(params) {
  const verdict = await checkTargetAgainstControlOrigins(params);
  if (verdict.blocked) {
    throw createCloudError(
      'SSRF_CONTROL_ORIGIN_BLOCKED',
      verdict.reason || `Target ${String(params?.targetHost)}:${String(params?.targetPort)} is blocked by control-origin SSRF guard`,
    );
  }
  return verdict;
}

/**
 * Assert that a URL does not resolve to any blocked control-plane origin.
 * @param {string | URL} rawUrl
 * @param {{ blockedOrigins?: string[] | (() => string[]), lookupImpl?: (host: string, opts?: any) => Promise<any> }} [opts]
 */
async function assertUrlNotBlockedControlOrigin(rawUrl, opts = {}) {
  const parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  const portNum = parsed.port
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80);
  return await assertTargetNotBlockedControlOrigin({
    targetHost: parsed.hostname,
    targetPort: portNum,
    blockedOrigins: opts.blockedOrigins,
    lookupImpl: opts.lookupImpl,
  });
}

const DEFAULT_GUARDED_FETCH_TIMEOUT_MS = 15_000;
const SSRF_BLOCKED_CODES = new Set(['SSRF_CONTROL_ORIGIN_BLOCKED', 'SSRF_REDIRECT_BLOCKED']);

/**
 * True when an error was raised by the control-origin SSRF or redirect guard.
 * @param {unknown} error
 * @returns {boolean}
 */
function isControlOriginSsrfError(error) {
  const code = error && typeof error === 'object' ? /** @type {any} */ (error).code : '';
  return typeof code === 'string' && SSRF_BLOCKED_CODES.has(code);
}

/**
 * Build a fail-closed `SSRF_REDIRECT_BLOCKED` error when a guarded fetch returns 3xx.
 * @param {Response} response
 * @param {string | undefined} rawLabel
 * @returns {Error | null}
 */
function redirectBlockedErrorForResponse(response, rawLabel) {
  const status = Number(response?.status);
  const isRedirect = response?.type === 'opaqueredirect' || (status >= 300 && status < 400);
  if (!isRedirect) return null;
  const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : 'Cloud HTTP';
  const location = typeof response?.headers?.get === 'function' ? (response.headers.get('location') || '') : '';
  const codeStatus = Number.isFinite(status) ? status : 0;
  return Object.assign(
    createCloudError('SSRF_REDIRECT_BLOCKED', `${label} redirect (HTTP ${codeStatus || 300}) is blocked (fail-closed)`),
    { status: codeStatus, location },
  );
}

/**
 * Execute an outbound cloud HTTP fetch with mandatory control-origin SSRF
 * verification, `redirect: 'manual'` fail-closed 3xx blocking, and a bounded
 * request timeout.
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   blockedOrigins?: string[] | (() => string[]),
 *   lookupImpl?: (host: string, opts?: any) => Promise<any>,
 *   timeoutMs?: number,
 *   label?: string,
 * }} [opts]
 * @returns {Promise<Response>}
 */
async function guardedCloudFetch(url, init = {}, opts = {}) {
  const targetUrl = url instanceof URL ? url.toString() : String(url);
  await assertUrlNotBlockedControlOrigin(targetUrl, {
    blockedOrigins: opts.blockedOrigins,
    lookupImpl: opts.lookupImpl,
  });
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : DEFAULT_GUARDED_FETCH_TIMEOUT_MS;
  const response = await fetchImpl(targetUrl, {
    ...init,
    redirect: 'manual',
    signal: init.signal || AbortSignal.timeout(timeoutMs),
  });
  const redirectErr = redirectBlockedErrorForResponse(response, opts.label);
  if (redirectErr) throw redirectErr;
  return response;
}

module.exports = {
  CAPTAIN_CLOUD_CONTROL_SCOPE,
  isCaptainCloudControlRoute,
  isInternalControlScope,
  listRegisteredInternalScopes,
  registerControlOrigin,
  unregisterControlOrigin,
  getRegisteredControlOrigins,
  registerControlSecret,
  unregisterControlSecret,
  stripControlBridgeSecretsFromEnv,
  checkTargetAgainstControlOrigins,
  assertTargetNotBlockedControlOrigin,
  assertUrlNotBlockedControlOrigin,
  isControlOriginSsrfError,
  guardedCloudFetch,
};
