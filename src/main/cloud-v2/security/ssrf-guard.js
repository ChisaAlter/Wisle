'use strict';

/**
 * SSRF Guard & IP-Pinned HTTP/HTTPS Connector (eliminating DNS-rebinding TOCTOU).
 *
 * Address parsing, IP classification, URL validation, and Happy Eyeballs DNS resolution
 * live in `./ssrf-address.js`; proxy tunneling lives in `./proxy-agent.js`.
 */

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { createCloudError } = require('../../crypto-envelope');
const {
  classifyIpAddress,
  assertAllowedIp,
  isLoopbackHostname,
  assertLoopbackOriginAllowed,
  parseAndValidateTargetUrl,
  resolvePinnedAddress,
  resolvePinnedAddresses,
} = require('./ssrf-address');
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

const HAPPY_EYEBALLS_RETRYABLE_CODES = Object.freeze(new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'SSRF_CONNECT_TIMEOUT',
]));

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
    const rawSocket = net.connect({ host: pinnedIp, port, family, lookup: pinnedLookup });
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
    if (typeof cb === 'function') cb(null, socket);
    return socket;
  };
  return agent;
}

/** @param {http.IncomingMessage} res @param {number} maxBytes */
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

/** @param {http.IncomingHttpHeaders} raw */
function normalizeResponseHeaders(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
    else if (typeof v === 'string') out[k.toLowerCase()] = v;
  }
  return out;
}

/** @param {URL} parsedUrl @param {Record<string, string> | undefined} initHeaders @param {Buffer | null} bodyBuf */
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
 * Resolve either a single proxied connector or an ordered list of direct IP-pinned
 * connectors (Happy Eyeballs IPv6 -> IPv4 fallback) from a single DNS lookup.
 * @param {URL} parsedUrl
 * @param {SsrfPolicy} policy
 * @param {DnsLookupFn} dnsLookup
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | undefined} env
 */
async function resolveFetchConnectors(parsedUrl, policy, dnsLookup, env) {
  const isHttps = parsedUrl.protocol === 'https:';
  const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : (isHttps ? 443 : 80);
  const originalHostname = parsedUrl.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const proxyUrl = resolveProxyUrl(parsedUrl, policy, env);
  if (proxyUrl) {
    assertProxyTargetAllowed(originalHostname, isHttps, policy, { classifyIpAddress, assertAllowedIp });
    if (isLoopbackHostname(originalHostname)) assertLoopbackOriginAllowed(parsedUrl, policy);
    return [{
      isHttps, port, connectHost: originalHostname, pinnedIp: `proxy:${proxyUrl.host}`,
      makeAgent: () => createProxiedAgent({ isHttps, proxyUrl, originalHostname, port, policy }),
    }];
  }
  const candidates = await resolvePinnedAddresses(originalHostname, policy, dnsLookup, { isHttps });
  for (const pinned of candidates) {
    if (pinned.category === 'loopback') assertLoopbackOriginAllowed(parsedUrl, policy);
    if (!isHttps && policy.allowHttp !== true && pinned.category === 'public') {
      throw createCloudError('SSRF_INSECURE_HTTP_BLOCKED', 'Cleartext http: is forbidden for public IP targets');
    }
  }
  return candidates.map((pinned) => ({
    isHttps, port, connectHost: pinned.address, pinnedIp: pinned.address,
    makeAgent: () => createPinnedAgent({ isHttps, pinnedIp: pinned.address, family: pinned.family, originalHostname, port, policy }),
  }));
}

/** @param {unknown} err @param {AbortSignal | undefined} signal */
function isCandidateFallbackError(err, signal) {
  if (signal?.aborted || !err || typeof err !== 'object') return false;
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  return code !== 'ABORT_ERR' && HAPPY_EYEBALLS_RETRYABLE_CODES.has(code);
}

/**
 * Execute one HTTP/HTTPS request attempt against a single resolved connector.
 * Separates TCP/TLS `connectTimeoutMs` from the full HTTP exchange `timeoutMs` so
 * Happy Eyeballs fallback ONLY happens strictly before the socket finishes connecting
 * (`!socketConnected`) — never replaying an in-flight or non-idempotent POST.
 * @param {{ isHttps: boolean, port: number, connectHost: string, pinnedIp: string, makeAgent: () => http.Agent | https.Agent }} connector
 * @param {URL} parsedUrl
 * @param {string} method
 * @param {Record<string, string>} headers
 * @param {Buffer | null} bodyBuf
 * @param {AbortSignal | undefined} signal
 * @param {number} timeoutMs
 * @param {number | null} connectTimeoutMs
 * @param {number} maxResponseBytes
 * @returns {Promise<{ response?: PinnedResponse, error?: unknown, responseReceived: boolean, socketConnected: boolean }>}
 */
async function attemptSingleFetch(connector, parsedUrl, method, headers, bodyBuf, signal, timeoutMs, connectTimeoutMs, maxResponseBytes) {
  const agent = connector.makeAgent();
  const requestOptions = {
    host: connector.connectHost,
    port: connector.port,
    method,
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    headers,
    agent,
    timeout: timeoutMs,
    signal,
  };
  return await new Promise((resolve) => {
    let settled = false;
    let responseReceived = false;
    let socketConnected = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let connectTimer = null;
    const clearConnectTimer = () => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };
    const finishErr = (/** @type {unknown} */ err) => {
      if (settled) return;
      settled = true;
      clearConnectTimer();
      agent.destroy();
      resolve({ error: err, responseReceived, socketConnected });
    };

    const onResponse = (/** @type {http.IncomingMessage} */ res) => {
      responseReceived = true;
      socketConnected = true;
      clearConnectTimer();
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
          clearConnectTimer();
          agent.destroy();
          resolve({
            responseReceived: true,
            socketConnected: true,
            response: {
              status,
              statusText: res.statusMessage || '',
              ok: status >= 200 && status < 300,
              url: parsedUrl.toString(),
              pinnedIp: connector.pinnedIp,
              headers: normalizeResponseHeaders(res.headers),
              bodyBuffer,
              text: () => bodyBuffer.toString('utf8'),
              json: () => JSON.parse(bodyBuffer.toString('utf8')),
            },
          });
        })
        .catch(finishErr);
    };

    const req = connector.isHttps
      ? https.request(requestOptions, onResponse)
      : http.request(requestOptions, onResponse);
    req.on('socket', (sock) => {
      const readyEvent = connector.isHttps ? 'secureConnect' : 'connect';
      const markConnected = () => {
        socketConnected = true;
        clearConnectTimer();
      };
      if (!sock.connecting && (!connector.isHttps || /** @type {tls.TLSSocket} */ (sock).authorized !== undefined)) {
        markConnected();
        return;
      }
      sock.once(readyEvent, markConnected);
    });
    if (connectTimeoutMs !== null) {
      connectTimer = setTimeout(() => {
        if (!socketConnected && !settled) {
          req.destroy(createCloudError('SSRF_CONNECT_TIMEOUT', `Connect timed out after ${connectTimeoutMs}ms`));
        }
      }, connectTimeoutMs);
    }
    req.on('timeout', () => {
      req.destroy(createCloudError('SSRF_TIMEOUT', `Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', finishErr);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Execute an SSRF-hardened HTTP/HTTPS request (direct IP-pinned or HTTP(S) CONNECT proxy).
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
  const connectors = await resolveFetchConnectors(parsedUrl, policy, dnsLookup, options.env);
  const method = (init.method || 'GET').toUpperCase();
  const bodyBuf = init.body === undefined || init.body === null
    ? null
    : (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), 'utf8'));
  const headers = buildPinnedRequestHeaders(parsedUrl, init.headers, bodyBuf);

  const deadlineMs = Date.now() + timeoutMs;
  /** @type {unknown} */
  let lastError;
  for (let i = 0; i < connectors.length; i += 1) {
    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const hasMore = i < connectors.length - 1;
    const connectTimeoutMs = hasMore
      ? Math.min(remainingMs, Math.max(250, Math.min(3000, Math.floor(remainingMs / 2))))
      : null;
    const result = await attemptSingleFetch(
      connectors[i], parsedUrl, method, headers, bodyBuf, init.signal, remainingMs, connectTimeoutMs, maxResponseBytes,
    );
    if (result.response) return result.response;
    lastError = result.error;
    const canFallback = hasMore
      && !result.responseReceived
      && !result.socketConnected
      && isCandidateFallbackError(result.error, init.signal)
      && Date.now() < deadlineMs;
    if (!canFallback) {
      throw result.error;
    }
  }
  throw lastError || createCloudError('SSRF_DNS_EMPTY', `No reachable addresses for ${parsedUrl.hostname}`);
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
