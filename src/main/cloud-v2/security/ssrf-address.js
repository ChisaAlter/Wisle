'use strict';

/**
 * IP Parsing, SSRF Classification, URL Validation, and Happy Eyeballs DNS Resolution.
 *
 * Extracted from `ssrf-guard.js` so address/policy validation and HTTP/CONNECT
 * transport remain small, single-responsibility modules.
 */

const { createCloudError } = require('../../crypto-envelope');

/**
 * @typedef {import('./ssrf-guard').SsrfPolicy} SsrfPolicy
 * @typedef {import('./ssrf-guard').IpValidationContext} IpValidationContext
 * @typedef {import('./ssrf-guard').DnsLookupFn} DnsLookupFn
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
  if (nums.length === 1) return [(last >>> 24) & 255, (last >>> 16) & 255, (last >>> 8) & 255, last & 255];
  if (nums.length === 2) return [nums[0], (last >>> 16) & 255, (last >>> 8) & 255, last & 255];
  if (nums.length === 3) return [nums[0], nums[1], (last >>> 8) & 255, last & 255];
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

/** @param {[number, number, number, number]} octets */
function isReservedIpv4([a, b, c]) {
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return a >= 224;
}

/** @param {[number, number, number, number]} octets */
function isTunFakeIpIpv4([a, b]) {
  return a === 198 && (b === 18 || b === 19);
}

/** @param {[number, number, number, number]} octets */
function isImdsOrLinkLocalIpv4([a, b, c, d]) {
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return a === 192 && b === 0 && c === 0 && d === 192;
}

/** @param {[number, number, number, number]} octets */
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

/** @param {number[]} h @param {number} count */
function hasLeadingZeroHextets(h, count) {
  for (let i = 0; i < count; i += 1) {
    if (h[i] !== 0) return false;
  }
  return true;
}

/**
 * Extract embedded IPv4 octets from IPv4-mapped, translated, NAT64, compatible, or 6to4 IPv6.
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

/** @param {number[]} h */
function isReservedIpv6(h) {
  if ((h[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (h[0] === 0x2001 && (h[1] === 0x0db8 || h[1] === 0x0000)) return true; // doc & Teredo
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // local NAT64 64:ff9b:1::/48
  return false;
}

/** @param {number[]} h */
function isAwsIpv6Imds(h) {
  return h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254;
}

/**
 * Standard desktop TUN Fake-IP prefix (`fdfe:dcba:9876::/64` used by sing-box / Mihomo / Clash).
 * Never blanket-opens `fc00::/7` ULA space for arbitrary private destinations.
 * @param {number[]} h
 */
function isTunFakeIpIpv6(h) {
  return h[0] === 0xfdfe && h[1] === 0xdcba && h[2] === 0x9876 && h[3] === 0;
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
  if (isTunFakeIpIpv6(h)) return 'tun_fake_ip';
  if ((h[0] & 0xfe00) === 0xfc00) return 'private';
  if (isReservedIpv6(h)) return 'reserved';
  return 'public';
}

/**
 * Parse and classify any IP literal (canonical or obfuscated IPv4/IPv6).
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
 * TUN Fake-IP (`198.18.0.0/15` or `fdfe:dcba:9876::/64`) is permitted ONLY when
 * returned by OS DNS for an HTTPS hostname request and `policy.allowTunFakeIp !== false`.
 * @param {string} rawIp
 * @param {SsrfPolicy} [policy]
 * @param {IpValidationContext} [context]
 * @returns {{ family: 4 | 6, normalizedIp: string, category: string }}
 */
function assertAllowedIp(rawIp, policy = {}, context = {}) {
  const info = classifyIpAddress(rawIp);
  if (!info) throw createCloudError('SSRF_INVALID_IP', `Refusing unparseable IP address: ${rawIp}`);
  if (info.category === 'imds_link_local') {
    throw createCloudError('SSRF_IMDS_BLOCKED', `Link-local/IMDS address is permanently blocked: ${info.normalizedIp}`);
  }
  if (info.category === 'unspecified') {
    throw createCloudError('SSRF_UNSPECIFIED_BLOCKED', `Unspecified address is blocked: ${info.normalizedIp}`);
  }
  if (info.category === 'tun_fake_ip') {
    const allowedFakeIp = context.dnsResolved === true && context.isHttps === true && policy.allowTunFakeIp !== false;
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
 * Order validated DNS candidates per Happy Eyeballs (RFC 8305):
 * prefer IPv6 first, then interleave IPv6 -> IPv4 while preserving verbatim order
 * within each family and deduplicating identical normalized IPs.
 * @param {Array<{ address: string, family: 4 | 6, category: string }>} checked
 * @returns {Array<{ address: string, family: 4 | 6, category: string }>}
 */
function orderHappyEyeballsCandidates(checked) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Array<{ address: string, family: 4 | 6, category: string }>} */
  const v6 = [];
  /** @type {Array<{ address: string, family: 4 | 6, category: string }>} */
  const v4 = [];
  for (const item of checked) {
    if (seen.has(item.address)) continue;
    seen.add(item.address);
    if (item.family === 6) v6.push(item);
    else v4.push(item);
  }
  /** @type {Array<{ address: string, family: 4 | 6, category: string }>} */
  const ordered = [];
  const maxLen = Math.max(v6.length, v4.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < v6.length) ordered.push(v6[i]);
    if (i < v4.length) ordered.push(v4[i]);
  }
  return ordered;
}

/**
 * Resolve and validate all DNS answers for `hostname` (fail-closed if ANY answer is forbidden).
 * Returns deduplicated candidates ordered for Happy Eyeballs fallback (IPv6 -> IPv4).
 * @param {string} hostname
 * @param {SsrfPolicy} policy
 * @param {DnsLookupFn} dnsLookup
 * @param {{ isHttps?: boolean }} [context]
 * @returns {Promise<Array<{ address: string, family: 4 | 6, category: string }>>}
 */
async function resolvePinnedAddresses(hostname, policy, dnsLookup, context = {}) {
  const bare = hostname.replace(/^\[/, '').replace(/\]$/, '');
  const isHttps = context.isHttps === true;
  const literal = classifyIpAddress(bare);
  if (literal) {
    assertAllowedIp(literal.normalizedIp, policy, { dnsResolved: false, isHttps });
    return [{ address: literal.normalizedIp, family: literal.family, category: literal.category }];
  }
  const bareNoDot = bare.replace(/\.+$/, '').toLowerCase();
  if ((bareNoDot === 'localhost' || bareNoDot.endsWith('.localhost')) && policy.allowLoopbackDev !== true) {
    throw createCloudError('SSRF_LOOPBACK_BLOCKED', `Loopback hostname is blocked: ${bare}`);
  }
  const records = await dnsLookup(bare, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw createCloudError('SSRF_DNS_EMPTY', `DNS lookup returned no addresses for ${bare}`);
  }
  const validated = records.map((record) => {
    const checked = assertAllowedIp(record.address, policy, { dnsResolved: true, isHttps });
    return { address: checked.normalizedIp, family: checked.family, category: checked.category };
  });
  const ordered = orderHappyEyeballsCandidates(validated);
  if (ordered.length === 0) {
    throw createCloudError('SSRF_DNS_EMPTY', `No valid IP addresses resolved for ${bare}`);
  }
  return ordered;
}

/**
 * Resolve and validate all DNS answers for `hostname`, returning the primary Happy Eyeballs candidate.
 * @param {string} hostname
 * @param {SsrfPolicy} policy
 * @param {DnsLookupFn} dnsLookup
 * @param {{ isHttps?: boolean }} [context]
 * @returns {Promise<{ address: string, family: 4 | 6, category: string }>}
 */
async function resolvePinnedAddress(hostname, policy, dnsLookup, context = {}) {
  return (await resolvePinnedAddresses(hostname, policy, dnsLookup, context))[0];
}

/** @param {string} hostname */
function isLoopbackHostname(hostname) {
  const bare = hostname.replace(/^\[/, '').replace(/\]$/, '');
  const literal = classifyIpAddress(bare);
  if (literal) return literal.category === 'loopback';
  const bareNoDot = bare.replace(/\.+$/, '').toLowerCase();
  return bareNoDot === 'localhost' || bareNoDot.endsWith('.localhost');
}

/** @param {URL} parsedUrl @param {SsrfPolicy} policy */
function assertLoopbackOriginAllowed(parsedUrl, policy) {
  if (!Array.isArray(policy.allowedLoopbackOrigins)) return;
  const normOrigin = parsedUrl.origin.toLowerCase();
  const allowedSet = new Set(policy.allowedLoopbackOrigins.map((o) => String(o).toLowerCase()));
  if (!allowedSet.has(normOrigin)) {
    throw createCloudError('SSRF_LOOPBACK_ORIGIN_DENIED', `Loopback origin not allowlisted: ${normOrigin}`);
  }
}

module.exports = {
  classifyIpAddress,
  assertAllowedIp,
  isLoopbackHostname,
  assertLoopbackOriginAllowed,
  parseAndValidateTargetUrl,
  resolvePinnedAddress,
  resolvePinnedAddresses,
};
