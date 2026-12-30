'use strict';

/**
 * Desktop Browser OAuth 2.1 PKCE (S256) Lifecycle Manager.
 *
 * Single unified sign-in flow for both primary Wisle Cloud and OAuth-enabled
 * external/self-hosted clouds:
 * - Probes `/api/v1/server-info` (404/501 falls back to `/auth/authorize`).
 * - Rejects cross-origin `authorizationEndpoint` (`OAUTH_ORIGIN_MISMATCH`).
 * - Enforces single active flow; starting a new flow cleanly cancels the prior one.
 * - Accepts callback on ephemeral `127.0.0.1:0` loopback HTTP or `wisle://auth/callback`.
 * - Single-use constant-time CSRF `state` verification + replay digest tracking.
 * - Static CSP-locked HTML callback response (never reflects query params).
 * - Never exposes `codeVerifier`, `state`, or raw tokens via snapshot or IPC.
 */

const crypto = require('node:crypto');
const http = require('node:http');
const { constantTimeEqual } = require('../../../shared/secret');
const { canonicalizeOrigin } = require('../../../shared/env-contract/target-ref');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { openExternalHttp } = require('../../open-external');
const { assertNoTokenInUrl, createPkceChallenge, buildAuthorizationUrl } = require('./oauth-pkce');

const DEFAULT_CLIENT_ID = 'wisle-desktop';
const DEFAULT_SCOPE = 'openid profile spaces';
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_LOOPBACK_PATH = '/auth/callback';
const ACCEPTED_LOOPBACK_PATHS = new Set(['/auth/callback', '/callback']);
const DEEP_LINK_REDIRECT_URI = 'wisle://auth/callback';
const MAX_CONSUMED_STATE_DIGESTS = 256;

const CALLBACK_STYLE = [
  '*{box-sizing:border-box}',
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;',
  'background:#f9fafb;color:#0f1115;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}',
  '@media(prefers-color-scheme:dark){body{background:#151517;color:#f9fafb}main{background:#1b1b1c;border-color:rgba(255,255,255,.1)}p{color:#a1a1aa}}',
  'main{width:100%;max-width:400px;padding:28px;border-radius:14px;background:#fff;',
  'border:1px solid rgba(15,17,21,.08);text-align:center}',
  '.badge{width:44px;height:44px;margin:0 auto 14px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:600}',
  '.ok{background:rgba(16,185,129,.12);color:#059669}',
  '.err{background:rgba(239,68,68,.12);color:#dc2626}',
  'h1{margin:0 0 8px;font-size:17px;font-weight:600}p{margin:0;font-size:13px;line-height:1.55;color:#52525b}',
].join('');

const SUCCESS_HTML = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  `<title>Wisle 授权已完成</title><style>${CALLBACK_STYLE}</style></head>`,
  '<body><main><div class="badge ok">✓</div><h1>授权已完成</h1>',
  '<p>已安全返回 Wisle 桌面端，你可以关闭此页面。</p></main></body></html>',
].join('');

const ERROR_HTML = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  `<title>Wisle 授权未完成</title><style>${CALLBACK_STYLE}</style></head>`,
  '<body><main><div class="badge err">!</div><h1>授权未完成</h1>',
  '<p>授权已取消或验证未通过，请返回 Wisle 桌面端查看并重试。</p></main></body></html>',
].join('');

/** @param {string} rawState */
function stateDigest(rawState) {
  return crypto.createHash('sha256').update(rawState, 'utf8').digest('base64url');
}

/** @param {unknown} err */
function httpStatusOf(err) {
  if (err && typeof err === 'object' && 'status' in err) {
    const val = /** @type {{ status?: unknown }} */ (err).status;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return 0;
}

/**
 * Write a static CSP-locked HTML response without reflecting any query parameter.
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {string} html
 * @param {() => void} [onFlushed]
 */
function sendStaticHtml(res, statusCode, html, onFlushed) {
  if (res.headersSent || res.writableEnded) {
    onFlushed?.();
    return;
  }
  const body = Buffer.from(html, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store, max-age=0',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  res.end(body, () => onFlushed?.());
}

/** @param {any} serverInfo */
function oauthUnsupported(serverInfo) {
  if (serverInfo?.oauth?.enabled === false) return true;
  return Array.isArray(serverInfo?.authMethods)
    && serverInfo.authMethods.length > 0
    && !serverInfo.authMethods.includes('pkce');
}

/** @param {any} provider @param {string} origin */
async function probeAuthorizeEndpoint(provider, origin) {
  /** @type {any} */
  let serverInfo = null;
  try {
    serverInfo = await provider.getServerInfo({ accessToken: '' });
  } catch (err) {
    const status = httpStatusOf(err);
    if (status !== 404 && status !== 501) throw err;
  }
  if (oauthUnsupported(serverInfo)) {
    throw createCloudError('OAUTH_UNSUPPORTED', '该服务未启用浏览器授权登录');
  }
  return resolveSameOriginAuthorizeEndpoint(origin, serverInfo?.oauth?.authorizationEndpoint);
}

/**
 * Resolve `authorizationEndpoint` against `origin` and reject cross-origin redirects.
 * @param {string} origin
 * @param {string | undefined} rawEndpoint
 * @returns {string}
 */
function resolveSameOriginAuthorizeEndpoint(origin, rawEndpoint) {
  const candidate = typeof rawEndpoint === 'string' && rawEndpoint.trim() ? rawEndpoint.trim() : '/auth/authorize';
  let parsed;
  try {
    parsed = /^https?:\/\//i.test(candidate) ? new URL(candidate) : new URL(candidate, origin);
  } catch {
    throw createCloudError('OAUTH_ORIGIN_MISMATCH', '授权地址格式无效');
  }
  if (parsed.origin !== origin || parsed.username || parsed.password) {
    throw createCloudError('OAUTH_ORIGIN_MISMATCH', '授权地址与目标服务不一致，已阻止重定向');
  }
  assertNoTokenInUrl(parsed);
  return parsed.toString();
}

/**
 * @typedef {object} PendingFlow
 * @property {string} flowId
 * @property {'primary-cloud' | 'other-cloud'} kind
 * @property {string} origin
 * @property {string | null} displayName
 * @property {string} clientId
 * @property {string} redirectUri
 * @property {string} authorizeUrl
 * @property {string} state
 * @property {string} codeVerifier
 * @property {number} startedAtMs
 * @property {number} expiresAtMs
 * @property {boolean} consumed
 * @property {boolean} committing
 * @property {boolean} cancelled
 * @property {import('node:http').Server | null} server
 * @property {ReturnType<typeof setTimeout> | null} timer
 * @property {Promise<void> | null} closePromise
 * @property {any} provider
 * @property {(issued: any) => Promise<any>} completeLogin
 */

/**
 * @typedef {object} OAuthErrorView
 * @property {string} code
 * @property {string} message
 * @property {'primary-cloud' | 'other-cloud'} kind
 * @property {string} origin
 */

/**
 * @param {object} [options]
 * @param {(url: string) => Promise<boolean>} [options.openExternal]
 * @param {() => void} [options.onFocusMainWindow]
 * @param {() => number} [options.now]
 * @param {(line: string, category?: string) => void} [options.log]
 * @param {string} [options.clientId]
 * @param {number} [options.ttlMs]
 * @param {boolean} [options.enableLoopback]
 */
function createBrowserOAuthManager(options = {}) {
  const openExternal = typeof options.openExternal === 'function' ? options.openExternal : openExternalHttp;
  const onFocusMainWindow = typeof options.onFocusMainWindow === 'function' ? options.onFocusMainWindow : null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const clientId = typeof options.clientId === 'string' && options.clientId.trim()
    ? options.clientId.trim()
    : DEFAULT_CLIENT_ID;
  const ttlMs = Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : DEFAULT_TTL_MS;
  const enableLoopback = options.enableLoopback !== false;

  /** @type {PendingFlow | null} */
  let activeFlow = null;
  /** @type {OAuthErrorView | null} */
  let lastError = null;
  let startSeq = 0;
  let disposed = false;
  /** @type {Set<string>} */
  const consumedStateDigests = new Set();
  /** @type {Set<() => void>} */
  const listeners = new Set();

  function notify() {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* isolate listener errors */ }
    }
  }

  /** @param {string} rawState */
  function rememberConsumedState(rawState) {
    const digest = stateDigest(rawState);
    if (consumedStateDigests.has(digest)) return;
    if (consumedStateDigests.size >= MAX_CONSUMED_STATE_DIGESTS) {
      const oldest = consumedStateDigests.values().next().value;
      if (oldest) consumedStateDigests.delete(oldest);
    }
    consumedStateDigests.add(digest);
  }

  /** @param {import('node:http').Server | null} srv */
  function closeServerImmediate(srv) {
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        srv.close(() => resolve(undefined));
      } catch {
        resolve(undefined);
      }
    });
  }

  /** @param {PendingFlow} flow */
  function closeFlowResources(flow) {
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    if (flow.closePromise) return flow.closePromise;
    const server = flow.server;
    flow.server = null;
    flow.closePromise = closeServerImmediate(server);
    return flow.closePromise;
  }

  /** @param {PendingFlow} flow @param {string} code @param {string} message */
  function failFlow(flow, code, message) {
    if (flow.cancelled || activeFlow !== flow) return;
    flow.cancelled = true;
    activeFlow = null;
    lastError = { code, message, kind: flow.kind, origin: flow.origin };
    void closeFlowResources(flow);
    notify();
  }

  /** @param {PendingFlow} flow @param {string} code */
  async function finalizeWithCode(flow, code) {
    try {
      const issued = await flow.provider.exchangeAuthorizationCode({
        code,
        codeVerifier: flow.codeVerifier,
        redirectUri: flow.redirectUri,
        clientId: flow.clientId,
      });
      if (flow.cancelled || activeFlow !== flow) return;
      flow.committing = true;
      notify();
      await flow.completeLogin(issued);
      if (flow.cancelled || activeFlow !== flow) return;
      activeFlow = null;
      lastError = null;
      await closeFlowResources(flow);
      onFocusMainWindow?.();
      notify();
    } catch (err) {
      if (flow.cancelled || activeFlow !== flow) return;
      const codeName = errorCodeOf(err) || 'OAUTH_TOKEN_EXCHANGE_FAILED';
      const message = err instanceof Error ? err.message : '授权登录失败';
      log(`cloud-v2 oauth completion failed (${codeName})`, 'app');
      failFlow(flow, codeName, message);
    }
  }

  /**
   * Validate and consume an incoming callback query against `activeFlow`.
   * @param {URLSearchParams} params
   * @param {string | null} expectedFlowId
   * @param {boolean} deferClose
   * @returns {{ ok: boolean, statusCode: number, html: string, error?: Error, closeTarget?: PendingFlow }}
   */
  function applyCallback(params, expectedFlowId, deferClose) {
    const receivedState = params.get('state') || '';
    if (!receivedState) {
      return {
        ok: false, statusCode: 400, html: ERROR_HTML,
        error: createCloudError('OAUTH_STATE_MISSING', '授权回调缺少校验参数'),
      };
    }
    const flow = activeFlow;
    if (flow && now() > flow.expiresAtMs && !flow.consumed) {
      rememberConsumedState(flow.state);
      failFlow(flow, 'OAUTH_TIMEOUT', '浏览器授权已超时，请重新登录');
    }
    const current = activeFlow;
    if (!current || current.consumed || current.cancelled || !constantTimeEqual(current.state, receivedState)) {
      const replayed = consumedStateDigests.has(stateDigest(receivedState));
      return {
        ok: false, statusCode: 400, html: ERROR_HTML,
        error: createCloudError(
          replayed ? 'OAUTH_STATE_REPLAYED' : 'OAUTH_STATE_INVALID',
          replayed ? '该授权链接已失效，请重新发起登录' : '授权状态不匹配，请重新发起登录',
        ),
      };
    }
    if (expectedFlowId && current.flowId !== expectedFlowId) {
      return {
        ok: false, statusCode: 400, html: ERROR_HTML,
        error: createCloudError('OAUTH_STATE_INVALID', '授权回调地址不匹配'),
      };
    }
    current.consumed = true;
    rememberConsumedState(current.state);
    if (current.timer) {
      clearTimeout(current.timer);
      current.timer = null;
    }

    const oauthError = params.get('error');
    if (oauthError) {
      const err = createCloudError('OAUTH_CALLBACK_ERROR', '浏览器授权未完成，请重试');
      failFlow(current, 'OAUTH_CALLBACK_ERROR', err.message);
      return { ok: false, statusCode: 400, html: ERROR_HTML, error: err, closeTarget: current };
    }
    const code = (params.get('code') || '').trim();
    if (!code || /[\0\r\n]/.test(code)) {
      const err = createCloudError('OAUTH_CODE_MISSING', '授权回调缺少授权码');
      failFlow(current, 'OAUTH_CODE_MISSING', err.message);
      return { ok: false, statusCode: 400, html: ERROR_HTML, error: err, closeTarget: current };
    }
    if (!deferClose) void closeFlowResources(current);
    notify();
    void finalizeWithCode(current, code);
    return { ok: true, statusCode: 200, html: SUCCESS_HTML, closeTarget: current };
  }

  /** @param {string} flowId */
  async function startLoopback(flowId) {
    const server = http.createServer((req, res) => {
      if (req.method !== 'GET') {
        sendStaticHtml(res, 405, ERROR_HTML);
        return;
      }
      let parsed;
      try {
        parsed = new URL(req.url || '/', `http://${DEFAULT_LOOPBACK_HOST}`);
        assertNoTokenInUrl(parsed);
      } catch {
        sendStaticHtml(res, 400, ERROR_HTML);
        return;
      }
      if (!ACCEPTED_LOOPBACK_PATHS.has(parsed.pathname)) {
        sendStaticHtml(res, 404, ERROR_HTML);
        return;
      }
      const outcome = applyCallback(parsed.searchParams, flowId, true);
      sendStaticHtml(res, outcome.statusCode, outcome.html, () => {
        if (outcome.closeTarget) void closeFlowResources(outcome.closeTarget);
      });
    });

    await new Promise((resolve, reject) => {
      const onError = (/** @type {Error} */ err) => { server.off('listening', onListening); reject(err); };
      const onListening = () => { server.off('error', onError); resolve(undefined); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, DEFAULT_LOOPBACK_HOST);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string' || !addr.port) {
      server.close();
      throw createCloudError('OAUTH_LOOPBACK_FAILED', '无法监听本地回调端口');
    }
    return { server, redirectUri: `http://${DEFAULT_LOOPBACK_HOST}:${addr.port}${DEFAULT_LOOPBACK_PATH}` };
  }

  /**
   * @param {string | { flowId?: string, clearError?: boolean }} [opts]
   * @param {{ bumpSeq?: boolean }} [internal]
   */
  async function cancelActive(opts = {}, internal = {}) {
    if (internal.bumpSeq !== false) startSeq += 1;
    const flowId = typeof opts === 'string' ? opts : opts.flowId;
    const clearError = typeof opts !== 'object' || opts.clearError !== false;
    const target = activeFlow;
    if (target && (!flowId || target.flowId === flowId)) {
      target.cancelled = true;
      rememberConsumedState(target.state);
      activeFlow = null;
      await closeFlowResources(target);
    }
    if (clearError) lastError = null;
    notify();
    return { ok: true, cancelled: true };
  }

  /** @param {string | { flowId?: string, clearError?: boolean }} [opts] */
  function cancel(opts = {}) {
    return cancelActive(opts, { bumpSeq: true });
  }

  /** @param {PendingFlow} flow @param {number} seq */
  async function openOrCancel(flow, seq) {
    let opened = false;
    try {
      opened = await openExternal(flow.authorizeUrl);
    } catch (err) {
      if (seq === startSeq && activeFlow === flow) await cancelActive({ flowId: flow.flowId, clearError: false }, { bumpSeq: false });
      throw err;
    }
    if (disposed || seq !== startSeq || activeFlow !== flow) {
      if (activeFlow !== flow) await closeFlowResources(flow);
      throw createCloudError('OAUTH_CANCELLED', '浏览器授权已被取消或替换');
    }
    if (!opened) {
      const err = createCloudError('OAUTH_OPEN_BROWSER_FAILED', '无法打开系统浏览器');
      await cancelActive({ flowId: flow.flowId, clearError: true }, { bumpSeq: false });
      throw err;
    }
  }

  /**
   * @param {object} input
   * @param {'primary-cloud' | 'other-cloud'} input.kind
   * @param {string} input.origin
   * @param {string} [input.displayName]
   * @param {any} input.provider
   * @param {(issued: any) => Promise<any>} input.completeLogin
   */
  async function start(input) {
    if (disposed) throw createCloudError('OAUTH_CANCELLED', '授权管理器已关闭');
    const seq = ++startSeq;
    const assertCurrentStart = async (/** @type {import('node:http').Server | null} */ srv = null) => {
      if (!disposed && seq === startSeq) return;
      await closeServerImmediate(srv);
      throw createCloudError('OAUTH_CANCELLED', '浏览器授权已被新的登录请求替换或取消');
    };

    await cancelActive({ clearError: true }, { bumpSeq: false });
    await assertCurrentStart();
    const origin = canonicalizeOrigin(input.origin);
    if (origin === 'local') throw createCloudError('VALIDATION_ERROR', 'Invalid cloud origin');

    const authorizeEndpoint = await probeAuthorizeEndpoint(input.provider, origin);
    await assertCurrentStart();
    const pkce = createPkceChallenge();
    const flowId = crypto.randomUUID();
    /** @type {import('node:http').Server | null} */
    let server = null;
    let redirectUri = DEEP_LINK_REDIRECT_URI;
    if (enableLoopback) {
      try {
        const loopback = await startLoopback(flowId);
        server = loopback.server;
        redirectUri = loopback.redirectUri;
      } catch {
        server = null;
        redirectUri = DEEP_LINK_REDIRECT_URI;
      }
    }
    await assertCurrentStart(server);

    let authorizeUrl;
    try {
      authorizeUrl = buildAuthorizationUrl({
        authorizeEndpoint,
        clientId,
        redirectUri,
        scope: DEFAULT_SCOPE,
        pkce,
      });
    } catch (err) {
      await closeServerImmediate(server);
      throw err;
    }

    const startedAtMs = now();
    const expiresAtMs = startedAtMs + ttlMs;
    /** @type {PendingFlow} */
    const flow = {
      flowId,
      kind: input.kind,
      origin,
      displayName: typeof input.displayName === 'string' && input.displayName.trim() ? input.displayName.trim() : null,
      clientId,
      redirectUri,
      authorizeUrl,
      state: pkce.state,
      codeVerifier: pkce.codeVerifier,
      startedAtMs,
      expiresAtMs,
      consumed: false,
      committing: false,
      cancelled: false,
      server,
      timer: null,
      closePromise: null,
      provider: input.provider,
      completeLogin: input.completeLogin,
    };

    const timer = setTimeout(() => {
      if (activeFlow !== flow || flow.consumed || flow.cancelled) return;
      rememberConsumedState(flow.state);
      failFlow(flow, 'OAUTH_TIMEOUT', '浏览器授权已超时，请重新登录');
    }, ttlMs);
    if (typeof timer.unref === 'function') timer.unref();
    flow.timer = timer;

    activeFlow = flow;
    lastError = null;
    notify();

    await openOrCancel(flow, seq);

    return {
      ok: true,
      pending: true,
      flowId,
      kind: flow.kind,
      origin: flow.origin,
      displayName: flow.displayName,
    };
  }

  /** @param {string} rawUrl */
  function consumeDeepLink(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw createCloudError('OAUTH_CALLBACK_INVALID', '空的授权回调链接');
    }
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw createCloudError('OAUTH_CALLBACK_INVALID', '无效的授权回调链接');
    }
    if (parsed.protocol !== 'wisle:' || parsed.hostname.toLowerCase() !== 'auth' || parsed.pathname !== '/callback') {
      throw createCloudError('OAUTH_CALLBACK_INVALID', '意外的授权回调路径');
    }
    assertNoTokenInUrl(parsed);
    const outcome = applyCallback(parsed.searchParams, null, false);
    if (outcome.error) throw outcome.error;
    return outcome.ok;
  }

  /** @param {string} [flowId] */
  async function reopen(flowId) {
    const flow = activeFlow;
    if (!flow || flow.consumed || flow.cancelled || (flowId && flow.flowId !== flowId)) {
      throw createCloudError('OAUTH_NO_PENDING_FLOW', '当前没有等待中的浏览器授权');
    }
    const opened = await openExternal(flow.authorizeUrl);
    if (!opened) throw createCloudError('OAUTH_OPEN_BROWSER_FAILED', '无法打开系统浏览器');
    return { ok: true, flowId: flow.flowId };
  }

  /** @param {string} origin */
  async function openAccountCenter(origin) {
    const canonical = canonicalizeOrigin(origin);
    if (canonical === 'local') throw createCloudError('VALIDATION_ERROR', 'Invalid account center origin');
    const url = new URL('/account', canonical).toString();
    const opened = await openExternal(url);
    if (!opened) throw createCloudError('OAUTH_OPEN_BROWSER_FAILED', '无法打开系统浏览器');
    return { ok: true, url };
  }

  function getSnapshot() {
    return {
      pendingOAuth: activeFlow ? {
        phase: activeFlow.committing ? 'committing' : activeFlow.consumed ? 'exchanging' : 'waiting',
        flowId: activeFlow.flowId,
        kind: activeFlow.kind,
        origin: activeFlow.origin,
        displayName: activeFlow.displayName,
        startedAtMs: activeFlow.startedAtMs,
        expiresAtMs: activeFlow.expiresAtMs,
      } : null,
      oauthError: lastError ? { ...lastError } : null,
    };
  }

  return {
    start,
    reopen,
    cancel,
    consumeDeepLink,
    openAccountCenter,
    getSnapshot,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      startSeq += 1;
      const target = activeFlow;
      if (target) {
        target.cancelled = true;
        rememberConsumedState(target.state);
        activeFlow = null;
        void closeFlowResources(target);
      }
      listeners.clear();
    },
  };
}

module.exports = {
  createBrowserOAuthManager,
};
