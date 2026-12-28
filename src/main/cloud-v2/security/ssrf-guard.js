'use strict';

/**
 * SSRF Guard & IP-Pinned HTTP/HTTPS Connector (eliminating DNS-rebinding TOCTOU).
 *
 * Defense-in-depth invariants:
 * 1. Normalizes & validates IPv4 (including shorthand `127.1`, hex `0x7f000001`, octal,
 *    decimal integer), IPv6 (`::1`, `::`, `fe80::/10`, `fc00::/7`, `fd00:ec2::254`),
 *    IPv4-mapped IPv6 (`::ffff:127.0.0.1`, `::ffff:7f00:1`), and NAT64 (`64:ff9b::/96`).
 * 2. Cloud IMDS / link-local (`169.254.169.254`, `169.254.0.0/16`, `fd00:ec2::254`,
 *    `100.100.100.200`, `fe80::/10`) and unspecified (`0.0.0.0/8`, `::`) are ALWAYS
 *    blocked under every policy.
 * 3. Loopback (`127.0.0.0/8`, `::1`) and RFC1918/ULA private ranges are blocked by
 *    default unless explicitly opted-in (`allowLoopbackDev` / `allowPrivateNetwork`).
 * 4. Single DNS resolution (`all: true`) validates EVERY returned IP, then pins the
 *    selected IP directly in a custom `http.Agent`/`https.Agent` `createConnection`
 *    (preserving `Host` header and TLS `servername` SNI) and re-asserts
 *    `socket.remoteAddress` upon connect — eliminating DNS-rebinding TOCTOU.
 * 5. Enforces `redirect: 'manual'` semantics by rejecting all `3xx` responses with
 *    `SSRF_REDIRECT_BLOCKED`.
 */

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { createCloudError } = require('../../crypto-envelope');
const {
  resolveProxyUrl: resolveProxyUrlImpl,
  assertProxyTargetAllowed,
  createProxiedAgent: createProxiedAgentImpl,
  createScopedAgentPool,
} = require('./proxy-agent');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Sensitive environment variable patterns stripped from untrusted subprocesses. */
const SENSITIVE_ENV_PATTERNS = Object.freeze([
  /^WISLE_.*(?:TOKEN|SECRET|KEY|AUTH|COOKIE)/i,
  /^DSH_.*(?:TOKEN|SECRET|KEY|AUTH|COOKIE)/i,
  /^(?:OPENAI|ANTHROPIC|DEEPSEEK|AWS_SECRET|AWS_SESSION|GITHUB|STRIPE|SLACK)_/i,
  /(?:_API_KEY|_SECRET_KEY|_ACCESS_TOKEN|_REFRESH_TOKEN|_PRIVATE_KEY)$/i,
]);

/**
 * @typedef {object} SsrfPolicy
 * @property {boolean} [allowLoopbackDev]
 * @property {boolean} [allowPrivateNetwork]
 * @property {boolean} [allowHttp]
 * @property {boolean} [allowTunFakeIp]
 * @property {string[]} [allowedLoopbackOrigins]
 * @property {string | null} [proxyUrl]
 * @property {boolean} [bypassEnvProxy]
 *
 * @typedef {object} IpValidationContext
 * @property {boolean} [dnsResolved]
 * @property {boolean} [isHttps]
 *
 * @typedef {(hostname: string, options: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>} DnsLookupFn
 *
 * @typedef {object} PinnedFetchOptions
 * @property {SsrfPolicy} [policy]
 * @property {DnsLookupFn} [dnsLookup]
 * @property {number} [timeoutMs]
 * @property {number} [maxResponseBytes]
 * @property {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 *
 * @typedef {object} PinnedResponse
 * @property {number} status
 * @property {string} statusText
 * @property {boolean} ok
 * @property {string} url
 * @property {string} pinnedIp
 * @property {Record<string, string>} headers
 * @property {Buffer} bodyBuffer
 * @property {() => string} text
 * @property {() => unknown} json
 */

/**
 * Parse a single IPv4 numeric component supporting decimal, hex (`0x..`), and octal (`0..`).
 * @param {string} part
 * @returns {number | null}
 */
function parseIpv4Part(part) {
  if (!part) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
    const v = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const v = Number.parseInt(part, 8);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  if (/^\d+$/.test(part)) {
    const v = Number.parseInt(part, 10);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  return null;
}

/**
 * Parse non-canonical IPv4 notations (`127.1`, `0x7f000001`, `2130706433`, `0177.0.0.1`, `a.b.c.d`)
 * into a 4-octet array, or `null` if not an IPv4 literal.
 * @param {string} raw
 * @returns {[number, number, number, number] | null}
 */
function parseIpv4Octets(raw) {
  const parts = raw.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  /** @type {number[]} */
  const nums = [];
  for (const part of parts) {
    const parsed = parseIpv4Part(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }
  const last = nums[nums.length - 1];
  const maxLast = 256 ** (5 - nums.length) - 1;
  if (last > maxLast) return null;
  for (let i = 0; i < nums.length - 1; i += 1) {
    if (nums[i] > 255) return null;
  }
  if (nums.length === 1) {
    return [(last >>> 24) & 255, (last >>> 16) & 255, (last >>> 8) & 255, last & 255];
  }
  if (nums.length === 2) {
    return [nums[0], (last >>> 16) & 255, (last >>> 8) & 255, last & 255];
  }
  if (nums.length === 3) {
    return [nums[0], nums[1], (last >>> 8) & 255, last & 255];
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/**
 * Parse an IPv6 literal (including IPv4-embedded suffix) into 8 16-bit hextets.
 * @param {string} raw
 * @returns {number[] | null}
 */
function parseIpv6Hextets(raw) {
  const cleaned = raw.replace(/^\[/, '').replace(/\]$/, '').split('%')[0].toLowerCase();
  if (!cleaned.includes(':')) return null;

  let expanded = cleaned;
  const lastColon = cleaned.lastIndexOf(':');
  const tail = cleaned.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    expanded = `${cleaned.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = expanded.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  /** @type {number[]} */
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

/**
 * Check whether an IPv4 octet tuple is a reserved/documentation/multicast/CGNAT range.
 * @param {[number, number, number, number]} octets
 * @returns {boolean}
 */
function isReservedIpv4([a, b, c]) {
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return a >= 224;
}

/**
 * Check whether an IPv4 octet tuple belongs to RFC 2544 (`198.18.0.0/15`), widely used
 * by desktop TUN proxies (Clash / Mihomo / Surge / sing-box) in Fake-IP mode.
 * @param {[number, number, number, number]} octets
 * @returns {boolean}
 */
function isTunFakeIpIpv4([a, b]) {
  return a === 198 && (b === 18 || b === 19);
}

/**
 * Check whether an IPv4 octet tuple is an IMDS or link-local metadata address.
 * @param {[number, number, number, number]} octets
 * @returns {boolean}
 */
function isImdsOrLinkLocalIpv4([a, b, c, d]) {
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return a === 192 && b === 0 && c === 0 && d === 192;
}

/**
 * Check whether an IPv4 octet tuple belongs to RFC1918 private space.
 * @param {[number, number, number, number]} octets
 * @returns {boolean}
 */
function isPrivateIpv4([a, b]) {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Classify 4 IPv4 octets into an SSRF security category.
 * @param {[number, number, number, number]} octets
 * @returns {'public' | 'loopback' | 'imds_link_local' | 'private' | 'unspecified' | 'reserved' | 'tun_fake_ip'}
 */
function classifyIpv4Octets(octets) {
  if (octets[0] === 0) return 'unspecified';
  if (octets[0] === 127) return 'loopback';
  if (isImdsOrLinkLocalIpv4(octets)) return 'imds_link_local';
  if (isPrivateIpv4(octets)) return 'private';
  if (isTunFakeIpIpv4(octets)) return 'tun_fake_ip';
  if (isReservedIpv4(octets)) return 'reserved';
  return 'public';
}

/**
 * @param {number[]} h
 * @param {number} count
 * @returns {boolean}
 */
function hasLeadingZeroHextets(h, count) {
  for (let i = 0; i < count; i += 1) {
    if (h[i] !== 0) return false;
  }
  return true;
}

/**
 * Extract embedded IPv4 octets from IPv4-mapped (`::ffff:0:0/96`), IPv4-translated
 * (`::ffff:0:0:0/96`), well-known NAT64 (`64:ff9b::/96`), IPv4-compatible (`::/96`),
 * or 6to4 (`2002::/16`) IPv6 hextets.
 * @param {number[]} h
 * @returns {[number, number, number, number] | null}
 */
function extractEmbeddedIpv4(h) {
  if (h[0] === 0x2002) {
    return [(h[1] >>> 8) & 255, h[1] & 255, (h[2] >>> 8) & 255, h[2] & 255];
  }
  const isMapped = hasLeadingZeroHextets(h, 5) && h[5] === 0xffff;
  const isTranslated = hasLeadingZeroHextets(h, 4) && h[4] === 0xffff && h[5] === 0;
  const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  const isCompat = hasLeadingZeroHextets(h, 6) && (h[6] !== 0 || h[7] > 1);
  if (!isMapped && !isTranslated && !isNat64 && !isCompat) return null;
  return [(h[6] >>> 8) & 255, h[6] & 255, (h[7] >>> 8) & 255, h[7] & 255];
}

/**
 * Check whether 8 IPv6 hextets belong to reserved/transition/discard ranges.
 * @param {number[]} h
 * @returns {boolean}
 */
function isReservedIpv6(h) {
  if ((h[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (h[0] === 0x2001 && (h[1] === 0x0db8 || h[1] === 0x0000)) return true; // doc & Teredo
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // local NAT64 64:ff9b:1::/48
  return false;
}

/**
 * Check whether 8 IPv6 hextets equal AWS IPv6 IMDS (`fd00:ec2::254`).
 * @param {number[]} h
 * @returns {boolean}
 */
function isAwsIpv6Imds(h) {
  return h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254;
}

/**
 * Classify 8 IPv6 hextets into an SSRF security category.
 * @param {number[]} h
 * @returns {'public' | 'loopback' | 'imds_link_local' | 'private' | 'unspecified' | 'reserved' | 'tun_fake_ip'}
 */
function classifyIpv6Hextets(h) {
  if (h.every((v) => v === 0)) return 'unspecified';
  if (hasLeadingZeroHextets(h, 7) && h[7] === 1) return 'loopback';
  const embedded = extractEmbeddedIpv4(h);
  if (embedded) return classifyIpv4Octets(embedded);
  if (isAwsIpv6Imds(h) || (h[0] & 0xffc0) === 0xfe80) return 'imds_link_local';
  if ((h[0] & 0xfe00) === 0xfc00) return 'private';
  if (isReservedIpv6(h)) return 'reserved';
  return 'public';
}

/**
 * Parse and classify any IP literal (canonical or obfuscated IPv4/IPv6).
 * Produces deterministic `normalizedIp` (canonical expanded hextets for IPv6) so
 * equivalent notations (`0:0:0:0:0:0:0:1` vs `::1`) compare identically.
 * @param {string} rawIp
 * @returns {{ family: 4 | 6, normalizedIp: string, category: 'public' | 'loopback' | 'imds_link_local' | 'private' | 'unspecified' | 'reserved' | 'tun_fake_ip' } | null}
 */
function classifyIpAddress(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp.trim()) return null;
  const trimmed = rawIp.trim();
  const v6 = parseIpv6Hextets(trimmed);
  if (v6) {
    const canonicalV6 = v6.map((g) => g.toString(16)).join(':');
    return { family: 6, normalizedIp: canonicalV6, category: classifyIpv6Hextets(v6) };
  }
  const v4 = parseIpv4Octets(trimmed);
  if (v4) {
    return { family: 4, normalizedIp: v4.join('.'), category: classifyIpv4Octets(v4) };
  }
  return null;
}

/**
 * Assert that a resolved or literal IP address is permitted under `policy`.
 * Throws a coded error on any forbidden range.
 *
 * RFC 2544 (`198.18.0.0/15`, `tun_fake_ip`) is permitted ONLY when returned by OS DNS
 * for an HTTPS hostname request (preserving TLS SNI + public CA cert verification) and
 * `policy.allowTunFakeIp !== false`. Direct IP literals and cleartext HTTP remain blocked.
 * @param {string} rawIp
 * @param {SsrfPolicy} [policy]
 * @param {IpValidationContext} [context]
 * @returns {{ family: 4 | 6, normalizedIp: string, category: string }}
 */
function assertAllowedIp(rawIp, policy = {}, context = {}) {
  const info = classifyIpAddress(rawIp);
  if (!info) {
    throw createCloudError('SSRF_INVALID_IP', `Refusing unparseable IP address: ${rawIp}`);
  }
  if (info.category === 'imds_link_local') {
    throw createCloudError('SSRF_IMDS_BLOCKED', `Link-local/IMDS address is permanently blocked: ${info.normalizedIp}`);
  }
  if (info.category === 'unspecified') {
    throw createCloudError('SSRF_UNSPECIFIED_BLOCKED', `Unspecified address is blocked: ${info.normalizedIp}`);
  }
  if (info.category === 'tun_fake_ip') {
    const allowedFakeIp = context.dnsResolved === true
      && context.isHttps === true
      && policy.allowTunFakeIp !== false;
    if (!allowedFakeIp) {
      throw createCloudError('SSRF_RESERVED_IP_BLOCKED', `Reserved/multicast IP address is blocked: ${info.normalizedIp}`);
    }
    return info;
  }
  if (info.category === 'reserved') {
    throw createCloudError('SSRF_RESERVED_IP_BLOCKED', `Reserved/multicast IP address is blocked: ${info.normalizedIp}`);
  }
  if (info.category === 'loopback' && policy.allowLoopbackDev !== true) {
    throw createCloudError('SSRF_LOOPBACK_BLOCKED', `Loopback address is blocked: ${info.normalizedIp}`);
  }
  if (info.category === 'private' && policy.allowPrivateNetwork !== true) {
    throw createCloudError('SSRF_PRIVATE_IP_BLOCKED', `Private network address is blocked: ${info.normalizedIp}`);
  }
  return info;
}

/**
 * Validate target URL syntax, scheme, credentials, and host-level rules before DNS resolution.
 * @param {string | URL} rawUrl
 * @param {SsrfPolicy} [policy]
 * @returns {URL}
 */
function parseAndValidateTargetUrl(rawUrl, policy = {}) {
  /** @type {URL} */
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl));
  } catch {
    throw createCloudError('SSRF_INVALID_URL', `Invalid target URL: ${String(rawUrl)}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw createCloudError('SSRF_PROTOCOL_BLOCKED', `Unsupported protocol: ${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw createCloudError('SSRF_CREDENTIALS_IN_URL', 'Embedded URL credentials are forbidden');
  }
  if (parsed.protocol === 'http:') {
    const allowHttp = policy.allowHttp === true || policy.allowLoopbackDev === true || policy.allowPrivateNetwork === true;
    if (!allowHttp) {
      throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public targets');
    }
  }
  return parsed;
}

/**
 * Resolve and validate all DNS answers for `hostname` (fail-closed if ANY answer is forbidden).
 * @param {string} hostname
 * @param {SsrfPolicy} policy
 * @param {DnsLookupFn} dnsLookup
 * @param {{ isHttps?: boolean }} [context]
 * @returns {Promise<{ address: string, family: 4 | 6, category: string }>}
 */
async function resolvePinnedAddress(hostname, policy, dnsLookup, context = {}) {
  const bare = hostname.replace(/^\[/, '').replace(/\]$/, '');
  const isHttps = context.isHttps === true;
  const literal = classifyIpAddress(bare);
  if (literal) {
    assertAllowedIp(literal.normalizedIp, policy, { dnsResolved: false, isHttps });
    return { address: literal.normalizedIp, family: literal.family, category: literal.category };
  }
  const bareNoDot = bare.replace(/\.+$/, '').toLowerCase();
  if (bareNoDot === 'localhost' || bareNoDot.endsWith('.localhost')) {
    if (policy.allowLoopbackDev !== true) {
      throw createCloudError('SSRF_LOOPBACK_BLOCKED', `Loopback hostname is blocked: ${bare}`);
    }
  }
  const records = await dnsLookup(bare, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw createCloudError('SSRF_DNS_EMPTY', `DNS lookup returned no addresses for ${bare}`);
  }
  /** @type {{ address: string, family: 4 | 6, category: string } | null} */
  let chosen = null;
  for (const record of records) {
    const checked = assertAllowedIp(record.address, policy, { dnsResolved: true, isHttps });
    if (!chosen) {
      chosen = { address: checked.normalizedIp, family: checked.family, category: checked.category };
    }
  }
  if (!chosen) {
    throw createCloudError('SSRF_DNS_EMPTY', `No valid IP addresses resolved for ${bare}`);
  }
  return chosen;
}

/**
 * Resolve an HTTP(S) proxy URL from explicit `policy.proxyUrl` or standard environment variables.
 * @param {URL} parsedUrl
 * @param {SsrfPolicy} [policy]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {URL | null}
 */
function resolveProxyUrl(parsedUrl, policy = {}, env = process.env) {
  return resolveProxyUrlImpl(parsedUrl, policy, env, classifyIpAddress);
}

/**
 * Create an HTTP/HTTPS Agent that tunnels through an HTTP(S) proxy via `CONNECT`.
 * @param {{ isHttps: boolean, proxyUrl: URL, originalHostname: string, port: number, policy: SsrfPolicy, keepAlive?: boolean, maxSockets?: number }} params
 * @returns {http.Agent | https.Agent}
 */
function createProxiedAgent(params) {
  return createProxiedAgentImpl({ ...params, guard: { classifyIpAddress, assertAllowedIp } });
}

/**
 * Create an IP-pinned HTTP or HTTPS Agent that connects directly to `pinnedIp`,
 * preserves TLS SNI (`servername = originalHostname`), and re-verifies `socket.remoteAddress`.
 * @param {{ isHttps: boolean, pinnedIp: string, family: 4 | 6, originalHostname: string, port: number, policy: SsrfPolicy, keepAlive?: boolean, maxSockets?: number }} params
 * @returns {http.Agent | https.Agent}
 */
function createPinnedAgent({ isHttps, pinnedIp, family, originalHostname, port, policy, keepAlive = false, maxSockets }) {
  const AgentCtor = isHttps ? https.Agent : http.Agent;
  const agent = new AgentCtor({
    keepAlive,
    keepAliveMsecs: 15_000,
    maxSockets: maxSockets ?? (keepAlive ? 6 : 1),
  });

  /** @type {http.Agent['createConnection']} */
  agent.createConnection = (_opts, cb) => {
    /** @type {net.LookupFunction} */
    const pinnedLookup = (_hostname, lookupOpts, callback) => {
      if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) {
        callback(null, [{ address: pinnedIp, family }]);
        return;
      }
      callback(null, pinnedIp, family);
    };
    const rawSocket = net.connect({
      host: pinnedIp,
      port,
      family,
      lookup: pinnedLookup,
    });
    const socket = isHttps
      ? tls.connect({
        socket: rawSocket,
        servername: net.isIP(originalHostname) ? undefined : originalHostname,
        rejectUnauthorized: true,
      })
      : rawSocket;

    const verifyRemote = () => {
      try {
        if (!rawSocket.remoteAddress) {
          throw createCloudError('SSRF_SOCKET_MISMATCH', 'Connected socket is missing remoteAddress');
        }
        assertAllowedIp(rawSocket.remoteAddress, policy, {
          dnsResolved: !classifyIpAddress(originalHostname),
          isHttps,
        });
        const actual = classifyIpAddress(rawSocket.remoteAddress);
        const expected = classifyIpAddress(pinnedIp);
        if (!actual || !expected || actual.normalizedIp !== expected.normalizedIp) {
          throw createCloudError(
            'SSRF_SOCKET_MISMATCH',
            `Socket connected to unexpected IP ${rawSocket.remoteAddress} (expected ${pinnedIp})`,
          );
        }
      } catch (err) {
        socket.destroy(/** @type {Error} */ (err));
      }
    };
    rawSocket.once('connect', verifyRemote);
    if (typeof cb === 'function') {
      cb(null, socket);
    }
    return socket;
  };
  return agent;
}

/**
 * Read an `http.IncomingMessage` stream up to `maxBytes` using async iteration.
 * @param {http.IncomingMessage} res
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readIncomingBounded(res, maxBytes) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const rawChunk of res) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    total += buf.length;
    if (total > maxBytes) {
      res.destroy();
      throw createCloudError('SSRF_RESPONSE_TOO_LARGE', `Response exceeded maximum ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Flatten Node's `IncomingHttpHeaders` into lowercase string map.
 * @param {http.IncomingHttpHeaders} raw
 * @returns {Record<string, string>}
 */
function normalizeResponseHeaders(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
    else if (typeof v === 'string') out[k.toLowerCase()] = v;
  }
  return out;
}

/**
 * Build outgoing HTTP headers preserving canonical `Host` and `Content-Length`.
 * @param {URL} parsedUrl
 * @param {Record<string, string> | undefined} initHeaders
 * @param {Buffer | null} bodyBuf
 * @returns {Record<string, string>}
 */
function buildPinnedRequestHeaders(parsedUrl, initHeaders, bodyBuf) {
  /** @type {Record<string, string>} */
  const headers = { Host: parsedUrl.host };
  if (initHeaders) {
    for (const [k, v] of Object.entries(initHeaders)) {
      if (k.toLowerCase() === 'host') continue;
      headers[k] = v;
    }
  }
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(bodyBuf.length);
  }
  return headers;
}

/**
 * Check whether `hostname` is a loopback literal IP or `localhost` / `*.localhost`.
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHostname(hostname) {
  const bare = hostname.replace(/^\[/, '').replace(/\]$/, '');
  const literal = classifyIpAddress(bare);
  if (literal) return literal.category === 'loopback';
  const bareNoDot = bare.replace(/\.+$/, '').toLowerCase();
  return bareNoDot === 'localhost' || bareNoDot.endsWith('.localhost');
}

/**
 * Enforce `policy.allowedLoopbackOrigins` when targeting a loopback host/IP.
 * @param {URL} parsedUrl
 * @param {SsrfPolicy} policy
 */
function assertLoopbackOriginAllowed(parsedUrl, policy) {
  if (!Array.isArray(policy.allowedLoopbackOrigins)) return;
  const normOrigin = parsedUrl.origin.toLowerCase();
  const allowedSet = new Set(policy.allowedLoopbackOrigins.map((o) => String(o).toLowerCase()));
  if (!allowedSet.has(normOrigin)) {
    throw createCloudError('SSRF_LOOPBACK_ORIGIN_DENIED', `Loopback origin not allowlisted: ${normOrigin}`);
  }
}

/**
 * Resolve either a proxied or direct IP-pinned connector for `pinnedFetch`.
 * @param {URL} parsedUrl
 * @param {SsrfPolicy} policy
 * @param {DnsLookupFn} dnsLookup
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | undefined} env
 */
async function resolveFetchConnector(parsedUrl, policy, dnsLookup, env) {
  const isHttps = parsedUrl.protocol === 'https:';
  const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : (isHttps ? 443 : 80);
  const originalHostname = parsedUrl.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const proxyUrl = resolveProxyUrl(parsedUrl, policy, env);
  if (proxyUrl) {
    assertProxyTargetAllowed(originalHostname, isHttps, policy, { classifyIpAddress, assertAllowedIp });
    if (isLoopbackHostname(originalHostname)) {
      assertLoopbackOriginAllowed(parsedUrl, policy);
    }
    return {
      isHttps, port, connectHost: originalHostname, pinnedIp: `proxy:${proxyUrl.host}`,
      agent: createProxiedAgent({ isHttps, proxyUrl, originalHostname, port, policy }),
    };
  }
  const pinned = await resolvePinnedAddress(originalHostname, policy, dnsLookup, { isHttps });
  if (pinned.category === 'loopback') {
    assertLoopbackOriginAllowed(parsedUrl, policy);
  }
  if (!isHttps && policy.allowHttp !== true && pinned.category === 'public') {
    throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public IP targets');
  }
  return {
    isHttps, port, connectHost: pinned.address, pinnedIp: pinned.address,
    agent: createPinnedAgent({ isHttps, pinnedIp: pinned.address, family: pinned.family, originalHostname, port, policy }),
  };
}

/**
 * Execute an SSRF-hardened HTTP/HTTPS request (direct IP-pinned or HTTP(S) CONNECT proxy).
 * - Eliminates DNS-rebinding TOCTOU on direct connections by pinning the resolved IP.
 * - Supports HTTP(S) CONNECT proxy tunneling while preserving SSRF checks & TLS SNI.
 * - Rejects all `3xx` redirects (`SSRF_REDIRECT_BLOCKED`).
 * @param {string | URL} rawUrl
 * @param {{ method?: string, headers?: Record<string, string>, body?: string | Buffer | null, signal?: AbortSignal }} [init]
 * @param {PinnedFetchOptions} [options]
 * @returns {Promise<PinnedResponse>}
 */
async function pinnedFetch(rawUrl, init = {}, options = {}) {
  const policy = options.policy || {};
  const dnsLookup = options.dnsLookup || /** @type {DnsLookupFn} */ (
    (host, opts) => dns.promises.lookup(host, opts)
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  const parsedUrl = parseAndValidateTargetUrl(rawUrl, policy);
  const { isHttps, port, connectHost, pinnedIp, agent } = await resolveFetchConnector(parsedUrl, policy, dnsLookup, options.env);

  const method = (init.method || 'GET').toUpperCase();
  const bodyBuf = init.body === undefined || init.body === null
    ? null
    : (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), 'utf8'));
  const headers = buildPinnedRequestHeaders(parsedUrl, init.headers, bodyBuf);

  const requestOptions = {
    host: connectHost,
    port,
    method,
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    headers,
    agent,
    timeout: timeoutMs,
    signal: init.signal,
  };
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (/** @type {unknown} */ err) => {
      if (settled) return;
      settled = true;
      agent.destroy();
      reject(err);
    };

    const onResponse = (/** @type {http.IncomingMessage} */ res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        res.destroy();
        finishErr(createCloudError('SSRF_REDIRECT_BLOCKED', `HTTP redirect ${status} is forbidden by SSRF policy`, { status }));
        return;
      }
      readIncomingBounded(res, maxResponseBytes)
        .then((bodyBuffer) => {
          if (settled) return;
          settled = true;
          agent.destroy();
          resolve({
            status,
            statusText: res.statusMessage || '',
            ok: status >= 200 && status < 300,
            url: parsedUrl.toString(),
            pinnedIp,
            headers: normalizeResponseHeaders(res.headers),
            bodyBuffer,
            text: () => bodyBuffer.toString('utf8'),
            json: () => JSON.parse(bodyBuffer.toString('utf8')),
          });
        })
        .catch(finishErr);
    };

    const req = isHttps
      ? https.request(requestOptions, onResponse)
      : http.request(requestOptions, onResponse);

    req.on('timeout', () => {
      req.destroy(createCloudError('SSRF_TIMEOUT', `Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', finishErr);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Strip sensitive cloud/provider/auth variables from an environment object before
 * spawning untrusted or external subprocesses.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
function sanitizeSubprocessEnv(env) {
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v !== 'string') continue;
    if (SENSITIVE_ENV_PATTERNS.some((re) => re.test(k))) continue;
    clean[k] = v;
  }
  return clean;
}

module.exports = {
  classifyIpAddress,
  assertAllowedIp,
  isLoopbackHostname,
  assertLoopbackOriginAllowed,
  parseAndValidateTargetUrl,
  resolvePinnedAddress,
  resolveProxyUrl,
  createPinnedAgent,
  createProxiedAgent,
  createScopedAgentPool,
  pinnedFetch,
  sanitizeSubprocessEnv,
};
