'use strict';

/**
 * HTTP(S) CONNECT Proxy Tunneling & Scoped Keep-Alive Agent Pool for Cloud v2.
 *
 * Preserves SSRF IP/hostname checks and TLS SNI + certificate verification when
 * tunneling through corporate/local HTTP(S) proxies (`policy.proxyUrl`,
 * `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, honoring `NO_PROXY`).
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { createCloudError } = require('../../crypto-envelope');

/**
 * @typedef {import('./ssrf-guard').SsrfPolicy} SsrfPolicy
 * @typedef {{
 *   classifyIpAddress: typeof import('./ssrf-guard').classifyIpAddress,
 *   assertAllowedIp: typeof import('./ssrf-guard').assertAllowedIp,
 * }} IpGuardDeps
 */

/**
 * Check whether `hostname` matches a `NO_PROXY` comma-separated rule list.
 * @param {string} hostname
 * @param {string | undefined} noProxyRaw
 * @returns {boolean}
 */
function isBypassedByNoProxy(hostname, noProxyRaw) {
  if (typeof noProxyRaw !== 'string' || !noProxyRaw.trim()) return false;
  const host = hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const ruleHost = entry.replace(/:\d+$/, '').replace(/^\./, '');
    if (ruleHost && (host === ruleHost || host.endsWith('.' + ruleHost))) return true;
  }
  return false;
}

/**
 * Pick raw proxy string from environment variables honoring protocol and `NO_PROXY`.
 * @param {URL} parsedUrl
 * @param {string} bareHost
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {string | null}
 */
function readEnvProxy(parsedUrl, bareHost, env) {
  if (isBypassedByNoProxy(bareHost, env.NO_PROXY || env.no_proxy)) return null;
  if (parsedUrl.protocol === 'https:') {
    return env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || null;
  }
  return env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || null;
}

/**
 * Parse and validate an HTTP(S) proxy URL string.
 * @param {string} rawProxy
 * @returns {URL}
 */
function parseProxyUrl(rawProxy) {
  const normalized = /^https?:\/\//i.test(rawProxy) ? rawProxy : `http://${rawProxy}`;
  let proxy;
  try {
    proxy = new URL(normalized);
  } catch {
    throw createCloudError('PROXY_INVALID_URL', `Invalid proxy URL configured: ${rawProxy}`);
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw createCloudError('PROXY_UNSUPPORTED_PROTOCOL', `Unsupported proxy protocol: ${proxy.protocol}`);
  }
  return proxy;
}

/**
 * Resolve an HTTP(S) proxy URL from explicit `policy.proxyUrl` or standard environment
 * variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`), honoring `NO_PROXY` and
 * skipping env proxies for loopback targets.
 * @param {URL} parsedUrl
 * @param {SsrfPolicy} [policy]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {IpGuardDeps['classifyIpAddress']} [classifyIp]
 * @returns {URL | null}
 */
function resolveProxyUrl(parsedUrl, policy = {}, env = process.env, classifyIp) {
  const bareHost = parsedUrl.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const lower = bareHost.toLowerCase();
  const isLoopback = classifyIp?.(bareHost)?.category === 'loopback'
    || lower === 'localhost'
    || lower.endsWith('.localhost');

  const explicit = typeof policy.proxyUrl === 'string' ? policy.proxyUrl.trim() : '';
  const rawProxy = explicit
    || (policy.bypassEnvProxy !== true && !isLoopback && env ? readEnvProxy(parsedUrl, bareHost, env) : null);
  return rawProxy && rawProxy.trim() ? parseProxyUrl(rawProxy.trim()) : null;
}

/**
 * Validate literal target IP/hostname against SSRF policy before dialing a proxy tunnel.
 * @param {string} originalHostname
 * @param {boolean} isHttps
 * @param {SsrfPolicy} policy
 * @param {IpGuardDeps} guard
 */
function assertProxyTargetAllowed(originalHostname, isHttps, policy, guard) {
  const bareTarget = originalHostname.replace(/^\[/, '').replace(/\]$/, '');
  const literal = guard.classifyIpAddress(bareTarget);
  if (literal) {
    guard.assertAllowedIp(literal.normalizedIp, policy, { dnsResolved: false, isHttps });
    if (!isHttps && policy.allowHttp !== true && literal.category === 'public') {
      throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public IP targets');
    }
    return;
  }
  const bareNoDot = bareTarget.replace(/\.+$/, '').toLowerCase();
  if (bareNoDot === 'localhost' || bareNoDot.endsWith('.localhost')) {
    if (policy.allowLoopbackDev !== true) {
      throw createCloudError('SSRF_LOOPBACK_BLOCKED', `Loopback hostname is blocked: ${bareTarget}`);
    }
    return;
  }
  if (!isHttps && policy.allowHttp !== true) {
    throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public IP targets');
  }
}

/**
 * Create an HTTP/HTTPS Agent that tunnels through an HTTP(S) proxy via `CONNECT`
 * while preserving TLS SNI + certificate verification for the target hostname.
 * @param {{ isHttps: boolean, proxyUrl: URL, originalHostname: string, port: number, policy: SsrfPolicy, keepAlive?: boolean, maxSockets?: number, guard: IpGuardDeps }} params
 * @returns {http.Agent | https.Agent}
 */
function createProxiedAgent({ isHttps, proxyUrl, originalHostname, port, policy, keepAlive = false, maxSockets, guard }) {
  const AgentCtor = isHttps ? https.Agent : http.Agent;
  const agent = new AgentCtor({
    keepAlive,
    keepAliveMsecs: 15_000,
    maxSockets: maxSockets ?? (keepAlive ? 6 : 1),
  });
  const proxyIsHttps = proxyUrl.protocol === 'https:';
  const proxyHost = proxyUrl.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : (proxyIsHttps ? 443 : 8080);
  const proxyAuth = (proxyUrl.username || proxyUrl.password)
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
    : null;
  const targetAuthority = originalHostname.includes(':') ? `[${originalHostname}]:${port}` : `${originalHostname}:${port}`;

  /** @type {http.Agent['createConnection']} */
  agent.createConnection = (_opts, cb) => {
    assertProxyTargetAllowed(originalHostname, isHttps, policy, guard);

    const proxySocket = proxyIsHttps
      ? tls.connect({
        host: proxyHost,
        port: proxyPort,
        servername: net.isIP(proxyHost) ? undefined : proxyHost,
        rejectUnauthorized: true,
      })
      : net.connect({ host: proxyHost, port: proxyPort });

    let settled = false;
    /** @type {Buffer[]} */
    const chunks = [];
    let headerBytes = 0;

    const cleanupHandshake = () => {
      proxySocket.off('data', onData);
      proxySocket.off('error', onHandshakeError);
      proxySocket.off('end', onPrematureClose);
      proxySocket.off('close', onPrematureClose);
    };

    const fail = (/** @type {Error} */ err) => {
      if (settled) return;
      settled = true;
      cleanupHandshake();
      // Keep a no-op error listener across destroy so post-failure socket errors
      // never crash the main process with an unhandled 'error' event.
      proxySocket.on('error', () => {});
      proxySocket.destroy();
      if (typeof cb === 'function') cb(err, /** @type {any} */ (undefined));
    };

    const onHandshakeError = (/** @type {Error} */ err) => {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
      const wrapped = (typeof code === 'string' && /^(?:PROXY_|SSRF_)/.test(code))
        ? err
        : createCloudError('PROXY_CONNECT_FAILED', `Proxy CONNECT socket error: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      fail(wrapped);
    };

    const onPrematureClose = () => {
      fail(createCloudError('PROXY_CONNECT_FAILED', 'Proxy closed connection before CONNECT response completed'));
    };

    const onData = (/** @type {Buffer} */ chunk) => {
      chunks.push(chunk);
      headerBytes += chunk.length;
      if (headerBytes > 16 * 1024) {
        fail(createCloudError('PROXY_CONNECT_FAILED', 'Proxy CONNECT response headers too large'));
        return;
      }
      const combined = Buffer.concat(chunks, headerBytes);
      const sep = combined.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const head = combined.subarray(0, sep).toString('latin1');
      const remainder = combined.subarray(sep + 4);
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/i.exec(head);
      const statusCode = statusMatch ? Number.parseInt(statusMatch[1], 10) : 0;
      if (statusCode !== 200) {
        fail(createCloudError('PROXY_CONNECT_FAILED', `Proxy rejected CONNECT tunnel (${statusCode || 'invalid'})`, { status: statusCode }));
        return;
      }
      proxySocket.off('data', onData);
      if (remainder.length > 0) proxySocket.unshift(remainder);
      /** @type {net.Socket | tls.TLSSocket} */
      let finalSocket;
      try {
        finalSocket = isHttps
          ? tls.connect({
            socket: proxySocket,
            servername: net.isIP(originalHostname) ? undefined : originalHostname,
            rejectUnauthorized: true,
          })
          : proxySocket;
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      settled = true;
      cleanupHandshake();
      if (typeof cb === 'function') cb(null, finalSocket);
    };

    proxySocket.on('error', onHandshakeError);
    proxySocket.on('end', onPrematureClose);
    proxySocket.on('close', onPrematureClose);
    proxySocket.on('data', onData);
    proxySocket.once(proxyIsHttps ? 'secureConnect' : 'connect', () => {
      const lines = [
        `CONNECT ${targetAuthority} HTTP/1.1`,
        `Host: ${targetAuthority}`,
        ...(proxyAuth ? [`Proxy-Authorization: ${proxyAuth}`] : []),
        '',
        '',
      ];
      proxySocket.write(lines.join('\r\n'));
    });
    return undefined;
  };
  return agent;
}

/**
 * Scoped keep-alive agent pool keyed by `(origin, pinnedIp, proxyKey)` with deterministic teardown.
 */
function createScopedAgentPool() {
  /** @type {Map<string, http.Agent | https.Agent>} */
  const pool = new Map();
  return {
    /**
     * @param {string} key
     * @param {() => http.Agent | https.Agent} factory
     * @returns {http.Agent | https.Agent}
     */
    getOrCreate(key, factory) {
      let existing = pool.get(key);
      if (!existing) {
        existing = factory();
        pool.set(key, existing);
      }
      return existing;
    },
    size: () => pool.size,
    destroyAll() {
      for (const agent of pool.values()) {
        try { agent.destroy(); } catch { /* already destroyed */ }
      }
      pool.clear();
    },
  };
}

module.exports = {
  isBypassedByNoProxy,
  resolveProxyUrl,
  assertProxyTargetAllowed,
  createProxiedAgent,
  createScopedAgentPool,
};
