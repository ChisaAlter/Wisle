/**
 * Federated self-hosted Wisle-Cloud directory, non-secret local cache,
 * and one-click node switching helpers (`mobile/web/cloud/cloud-linked-servers.js`).
 */

import {
  CloudGatewayError,
  apiJson,
  normalizeSafeExternalHttpUrl,
} from './cloud-api.js';
import { fetchWithCloudAuth, startExternalAuth } from './cloud-client.js';
import { formatCloudUiError, isSameCloudSession } from './cloud-session-ops.js';
import {
  CLOUD_LINKED_SERVERS_KEY,
  OFFICIAL_CLOUD_URL,
  loadCloudSessionForOrigin,
  normalizeServerUrl,
  switchActiveCloudOrigin,
} from './cloud-store.js';
import {
  CloudValidationError,
  buildLinkedServerUpdatePayload,
  normalizeLinkedServerItem as normalizeLinkedServerItemShared,
  normalizeNonEmptyText,
  normalizeOidcProviderId as normalizeOidcProviderIdShared,
  parseLinkedServerSecretReceipt as parseLinkedServerSecretReceiptShared,
  toFiniteMs,
  validateLinkedServerOrigin as validateLinkedServerOriginShared,
} from './cloud-validation.js';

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
 * }} CloudLinkedServerSecretResult
 * @typedef {{
 *   key: string,
 *   seq: number,
 *   actionSeq: number,
 *   loaded: boolean,
 *   loading: boolean,
 *   busy: boolean,
 *   enabled: boolean,
 *   cached: boolean,
 *   issuer: string,
 *   servers: CloudLinkedServer[],
 *   error: string,
 *   message: string,
 *   nameInput: string,
 *   originInput: string,
 *   allowAnyInput: boolean,
 *   secretResult: {
 *     serverId: string,
 *     serverName: string,
 *     oidcClientSecret: string,
 *     oidcEnvSnippet: string,
 *     copied: boolean,
 *   } | null,
 *   pendingSwitchUrl: string,
 *   pendingSwitchLabel: string,
 * }} LinkedServersUiState
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 */

/** @param {unknown} val @returns {val is Record<string, any>} */
function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

/** @type {Record<string, string>} */
const LOCALIZED_VALIDATION_MESSAGES = {
  ORIGIN_EMPTY: '服务器地址格式无效',
  ORIGIN_CONTROL_CHARS: '服务器地址格式无效',
  ORIGIN_MISSING_SCHEME: '服务器地址格式无效',
  ORIGIN_INVALID_URL: '服务器地址格式无效',
  ORIGIN_UNSUPPORTED_SCHEME: '自建服务器地址仅支持 HTTP 或 HTTPS 协议',
  ORIGIN_EMBEDDED_CREDENTIALS: '服务器地址不可包含内嵌账号密码',
  ORIGIN_NOT_BARE: '自建服务器地址仅支持协议与域名，不可包含路径、参数或锚点',
  ORIGIN_UNSPECIFIED_BIND: '服务器地址无效，请填写具体主机地址',
  ORIGIN_PUBLIC_HTTP: '公网自建服务器必须使用 HTTPS 加密地址',
  INVALID_PROVIDER_ID: '登录方式标识格式无效',
  SERVER_NOT_OBJECT: '服务器返回的服务器信息无效，请重试。',
  RECEIPT_NOT_OBJECT: '未收到有效接入凭据，请重试。',
  UPDATE_PAYLOAD_NOT_OBJECT: '缺少要更新的服务器信息',
  ALLOW_ANY_NOT_BOOLEAN: '访问策略参数无效',
  UPDATE_EMPTY: '缺少要更新的服务器信息',
};

/** @type {Record<string, string>} */
const FIELD_LABELS = {
  name: '服务器名称',
  'server.id': '服务器标识',
  oidcClientSecret: '接入密钥',
  oidcEnvSnippet: '接入配置',
};

/**
 * Map a shared `CloudValidationError` into a localized `CloudGatewayError`.
 * @param {CloudValidationError} error
 * @returns {CloudGatewayError}
 */
function toLocalizedGatewayError(error) {
  const status = error.code === 'INVALID_RESPONSE' ? 500 : 400;
  const fieldName = typeof error.details?.fieldName === 'string' ? error.details.fieldName : '';
  const fieldLabel = FIELD_LABELS[fieldName] || '参数';
  if (error.reason === 'FIELD_NOT_STRING') {
    return new CloudGatewayError(`${fieldLabel} 不能为空`, { code: error.code, status });
  }
  if (error.reason === 'FIELD_INVALID_TEXT') {
    return new CloudGatewayError(`${fieldLabel} 格式无效`, { code: error.code, status });
  }
  if (error.reason === 'SNIPPET_NOT_STRING' || error.reason === 'SNIPPET_INVALID') {
    return new CloudGatewayError(`服务器未返回有效的 ${fieldLabel}`, { code: error.code, status });
  }
  const message = LOCALIZED_VALIDATION_MESSAGES[error.reason] || error.message;
  return new CloudGatewayError(message, { code: error.code, status });
}

/**
 * Execute a shared validation helper and translate `CloudValidationError` into `CloudGatewayError`.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
function runCloudValidation(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof CloudValidationError) {
      throw toLocalizedGatewayError(error);
    }
    throw error;
  }
}

/**
 * Validate a strict bare server origin (`https://` or local/private `http://` without path, query, hash, or credentials).
 * @param {unknown} rawOrigin
 * @returns {string}
 */
export function validateLinkedServerOrigin(rawOrigin) {
  return runCloudValidation(() => validateLinkedServerOriginShared(rawOrigin));
}

/** @param {unknown} val @returns {string} */
function normalizeProviderId(val) {
  return runCloudValidation(() => normalizeOidcProviderIdShared(val));
}

/**
 * Normalize one non-sensitive linked-server entry and strip any secret properties.
 * @param {unknown} raw
 * @returns {CloudLinkedServer}
 */
export function normalizeLinkedServerItem(raw) {
  return runCloudValidation(() => normalizeLinkedServerItemShared(raw));
}

/**
 * @param {unknown} data
 * @param {string} fallbackIssuer
 * @returns {CloudLinkedServerSecretResult}
 */
function parseLinkedSecretReceipt(data, fallbackIssuer) {
  return runCloudValidation(() => parseLinkedServerSecretReceiptShared(data, fallbackIssuer));
}

/**
 * @param {string} serverUrl
 * @param {string} accessToken
 * @param {import('./cloud-api.js').CloudApiOptions} [options]
 * @returns {Promise<{ enabled: boolean, oidcIssuer: string | null, servers: CloudLinkedServer[] }>}
 */
export async function fetchLinkedServers(serverUrl, accessToken, options = {}) {
  const token = String(accessToken || '').trim();
  if (!token) throw new CloudGatewayError('请先登录 Wisle 账号。', { code: 'UNAUTHORIZED', status: 401 });
  try {
    const data = await apiJson(serverUrl, '/api/v1/linked-servers', {
      method: 'GET',
      accessToken: token,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    });
    const enabled = data?.enabled === true;
    const rawIssuer = typeof data?.oidcIssuer === 'string' && data.oidcIssuer.trim()
      ? validateLinkedServerOrigin(data.oidcIssuer)
      : null;
    const rawServers = Array.isArray(data?.servers) ? data.servers : [];
    return {
      enabled,
      oidcIssuer: rawIssuer,
      servers: rawServers.map(normalizeLinkedServerItem),
    };
  } catch (error) {
    if (error instanceof CloudGatewayError && error.status === 404) {
      return { enabled: false, oidcIssuer: null, servers: [] };
    }
    throw error;
  }
}

/**
 * @param {string} serverUrl
 * @param {string} accessToken
 * @param {{ name: string, serverOrigin: string, oidcProviderId?: string, allowAnyWisleUser?: boolean }} payload
 * @param {import('./cloud-api.js').CloudApiOptions} [options]
 * @returns {Promise<CloudLinkedServerSecretResult>}
 */
export async function createLinkedServer(serverUrl, accessToken, payload, options = {}) {
  const body = runCloudValidation(() => ({
    name: normalizeNonEmptyText(payload?.name, 'name', 80),
    serverOrigin: validateLinkedServerOriginShared(payload?.serverOrigin),
    oidcProviderId: normalizeOidcProviderIdShared(payload?.oidcProviderId),
    allowAnyWisleUser: payload?.allowAnyWisleUser === true,
  }));
  const token = String(accessToken || '').trim();
  if (!token) throw new CloudGatewayError('请先登录 Wisle 账号。', { code: 'UNAUTHORIZED', status: 401 });
  const data = await apiJson(serverUrl, '/api/v1/linked-servers', {
    method: 'POST',
    accessToken: token,
    body,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  return parseLinkedSecretReceipt(data, normalizeServerUrl(serverUrl));
}

/**
 * @param {string} serverUrl
 * @param {string} accessToken
 * @param {string} id
 * @param {{ name?: string, serverId?: string | null, allowAnyWisleUser?: boolean }} payload
 * @param {import('./cloud-api.js').CloudApiOptions} [options]
 * @returns {Promise<CloudLinkedServer>}
 */
export async function updateLinkedServer(serverUrl, accessToken, id, payload, options = {}) {
  const cleanId = runCloudValidation(() => normalizeNonEmptyText(id, 'server.id', 128));
  const body = runCloudValidation(() => buildLinkedServerUpdatePayload(payload));
  const token = String(accessToken || '').trim();
  if (!token) throw new CloudGatewayError('请先登录 Wisle 账号。', { code: 'UNAUTHORIZED', status: 401 });
  const data = await apiJson(serverUrl, `/api/v1/linked-servers/${encodeURIComponent(cleanId)}`, {
    method: 'PATCH',
    accessToken: token,
    body,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  return normalizeLinkedServerItem(isPlainObject(data?.server) ? data.server : data);
}

/**
 * @param {string} serverUrl
 * @param {string} accessToken
 * @param {string} id
 * @param {import('./cloud-api.js').CloudApiOptions} [options]
 * @returns {Promise<CloudLinkedServerSecretResult>}
 */
export async function rotateLinkedServerSecret(serverUrl, accessToken, id, options = {}) {
  const cleanId = runCloudValidation(() => normalizeNonEmptyText(id, 'server.id', 128));
  const token = String(accessToken || '').trim();
  if (!token) throw new CloudGatewayError('请先登录 Wisle 账号。', { code: 'UNAUTHORIZED', status: 401 });
  const data = await apiJson(serverUrl, `/api/v1/linked-servers/${encodeURIComponent(cleanId)}/rotate-secret`, {
    method: 'POST',
    accessToken: token,
    body: {},
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  return parseLinkedSecretReceipt(data, normalizeServerUrl(serverUrl));
}

/**
 * @param {string} serverUrl
 * @param {string} accessToken
 * @param {string} id
 * @param {import('./cloud-api.js').CloudApiOptions} [options]
 */
export async function deleteLinkedServer(serverUrl, accessToken, id, options = {}) {
  const cleanId = runCloudValidation(() => normalizeNonEmptyText(id, 'server.id', 128));
  const token = String(accessToken || '').trim();
  if (!token) throw new CloudGatewayError('请先登录 Wisle 账号。', { code: 'UNAUTHORIZED', status: 401 });
  await apiJson(serverUrl, `/api/v1/linked-servers/${encodeURIComponent(cleanId)}`, {
    method: 'DELETE',
    accessToken: token,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
}

/**
 * @param {Storage | null | undefined} [storage]
 * @returns {{ officialOrigin: string, officialUserId: string, updatedAtMs: number, servers: CloudLinkedServer[] }}
 */
export function loadCachedLinkedServers(storage = globalThis.localStorage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return { officialOrigin: '', officialUserId: '', updatedAtMs: 0, servers: [] };
  }
  try {
    const raw = storage.getItem(CLOUD_LINKED_SERVERS_KEY);
    if (!raw) return { officialOrigin: '', officialUserId: '', updatedAtMs: 0, servers: [] };
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.servers)) {
      return { officialOrigin: '', officialUserId: '', updatedAtMs: 0, servers: [] };
    }
    const officialOrigin = typeof parsed.officialOrigin === 'string' && parsed.officialOrigin.trim()
      ? validateLinkedServerOrigin(parsed.officialOrigin)
      : '';
    const officialUserId = typeof parsed.officialUserId === 'string' ? parsed.officialUserId.trim() : '';
    return {
      officialOrigin,
      officialUserId,
      updatedAtMs: toFiniteMs(parsed.updatedAtMs),
      servers: parsed.servers.map(normalizeLinkedServerItem),
    };
  } catch {
    return { officialOrigin: '', officialUserId: '', updatedAtMs: 0, servers: [] };
  }
}

/**
 * Persist ONLY non-secret linked server metadata so switching into a self-hosted node can still
 * offer the official-account server directory for quick node switching.
 * @param {{ officialOrigin: string, officialUserId?: string, servers: CloudLinkedServer[] }} payload
 * @param {Storage | null | undefined} [storage]
 */
function saveCachedLinkedServers({ officialOrigin, officialUserId = '', servers }, storage = globalThis.localStorage) {
  if (!storage || typeof storage.setItem !== 'function') return;
  const cleanServers = Array.isArray(servers) ? servers.map(normalizeLinkedServerItem) : [];
  const cleanOrigin = officialOrigin ? validateLinkedServerOrigin(officialOrigin) : '';
  storage.setItem(CLOUD_LINKED_SERVERS_KEY, JSON.stringify({
    version: 1,
    officialOrigin: cleanOrigin,
    officialUserId: String(officialUserId || '').trim(),
    updatedAtMs: Date.now(),
    servers: cleanServers,
  }));
}

/** @param {Storage | null | undefined} [storage] */
function clearCachedLinkedServers(storage = globalThis.localStorage) {
  if (!storage || typeof storage.removeItem !== 'function') return;
  storage.removeItem(CLOUD_LINKED_SERVERS_KEY);
}

/** @param {CloudSessionState} session @returns {string} */
function sessionLinkedKey(session) {
  return `${session.serverOrigin}::${session.serverMode}::${session.user?.id || ''}`;
}

/** @param {LinkedServersUiState} state @param {string} key */
function prepareLinkedLoadKey(state, key) {
  if (state.key !== key) {
    state.secretResult = null;
    state.pendingSwitchUrl = '';
    state.pendingSwitchLabel = '';
    state.message = '';
  }
  state.key = key;
  return (state.seq += 1);
}

/** @param {LinkedServersUiState} state @param {Storage | null | undefined} storage @param {string | null} [issuerOverride] */
function applyCachedDirectoryToState(state, storage, issuerOverride = null) {
  const cached = loadCachedLinkedServers(storage);
  state.loaded = true;
  state.loading = false;
  state.enabled = false;
  state.cached = cached.servers.length > 0;
  state.issuer = issuerOverride || cached.officialOrigin || '';
  state.servers = cached.servers;
  state.error = '';
}

/** @param {LinkedServersUiState} state @param {{ enabled: boolean, oidcIssuer: string | null, servers: CloudLinkedServer[] }} res @param {CloudSessionState} session @param {string} sessionUid @param {Storage | null | undefined} storage */
function applyFetchedLinkedServers(state, res, session, sessionUid, storage) {
  state.loaded = true;
  if (!res.enabled) {
    applyCachedDirectoryToState(state, storage, res.oidcIssuer);
    return;
  }
  const issuer = res.oidcIssuer || session.serverOrigin;
  state.enabled = true;
  state.cached = false;
  state.issuer = issuer;
  state.servers = res.servers;
  saveCachedLinkedServers({ officialOrigin: issuer, officialUserId: sessionUid, servers: res.servers }, storage);
}

/** @param {{ state: LinkedServersUiState, seq: number, session: CloudSessionState, sessionUid: string, storage: Storage | null | undefined, fetchImpl?: typeof fetch, getLiveState?: () => { session: CloudSessionState | null }, onDone?: () => void }} params */
async function fetchOfficialLinkedServers({ state, seq, session, sessionUid, storage, fetchImpl, getLiveState, onDone }) {
  const isSameActive = () => state.seq === seq && (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
  try {
    const res = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => fetchLinkedServers(session.serverOrigin, token, { fetchImpl }),
    });
    if (!isSameActive()) return;
    applyFetchedLinkedServers(state, res, session, sessionUid, storage);
  } catch (error) {
    if (isSameActive()) state.error = formatCloudUiError(error, '无法加载已关联自建服务器，请重试。');
  } finally {
    if (isSameActive()) {
      state.loading = false;
      onDone?.();
    }
  }
}

/**
 * @param {{
 *   state: LinkedServersUiState,
 *   session: CloudSessionState,
 *   force?: boolean,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveState?: () => { session: CloudSessionState | null },
 *   onDone?: () => void,
 * }} params
 */
export async function loadLinkedServersState({
  state,
  session,
  force = false,
  storage = globalThis.localStorage,
  fetchImpl,
  getLiveState,
  onDone,
}) {
  const key = sessionLinkedKey(session);
  if (!force && state.key === key && (state.loaded || state.loading)) return;
  const seq = prepareLinkedLoadKey(state, key);
  if (session.serverMode !== 'official') {
    applyCachedDirectoryToState(state, storage);
    onDone?.();
    return;
  }
  const prevCached = loadCachedLinkedServers(storage);
  const sessionUid = String(session.user?.id || '').trim();
  if (prevCached.officialUserId && sessionUid && prevCached.officialUserId !== sessionUid) {
    clearCachedLinkedServers(storage);
  }
  state.loading = true;
  state.error = '';
  if (force) onDone?.();
  await fetchOfficialLinkedServers({ state, seq, session, sessionUid, storage, fetchImpl, getLiveState, onDone });
}

/**
 * @param {{
 *   state: LinkedServersUiState,
 *   session: CloudSessionState,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveState?: () => { session: CloudSessionState | null },
 *   onRefresh?: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runCreateLinkedServer({ state, session, storage = globalThis.localStorage, fetchImpl, getLiveState, onRefresh, onToast }) {
  if (state.busy) return;
  const actionSeq = (state.actionSeq += 1);
  state.busy = true;
  state.error = '';
  state.message = '';
  onRefresh?.();
  const stillSame = () => state.actionSeq === actionSeq && (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
  try {
    const receipt = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => createLinkedServer(session.serverOrigin, token, {
        name: state.nameInput,
        serverOrigin: state.originInput,
        allowAnyWisleUser: state.allowAnyInput,
      }, { fetchImpl }),
    });
    if (!stillSame()) return;
    state.seq += 1;
    const nextServers = [...state.servers.filter((s) => s.id !== receipt.server.id), receipt.server];
    state.servers = nextServers;
    state.issuer = receipt.oidcIssuer || state.issuer || session.serverOrigin;
    state.nameInput = '';
    state.originInput = '';
    state.allowAnyInput = false;
    state.secretResult = {
      serverId: receipt.server.id,
      serverName: receipt.server.name,
      oidcClientSecret: receipt.oidcClientSecret,
      oidcEnvSnippet: receipt.oidcEnvSnippet,
      copied: false,
    };
    state.message = `已添加自建服务器「${receipt.server.name}」，请立即复制下方 .env 配置`;
    saveCachedLinkedServers({ officialOrigin: state.issuer, officialUserId: String(session.user?.id || ''), servers: nextServers }, storage);
    onToast?.(`已添加自建服务器「${receipt.server.name}」`, { tone: 'success' });
  } catch (error) {
    if (stillSame()) state.error = formatCloudUiError(error, '添加自建服务器失败，请重试。');
  } finally {
    if (stillSame()) {
      state.busy = false;
      onRefresh?.();
    }
  }
}

/**
 * @param {{
 *   state: LinkedServersUiState,
 *   session: CloudSessionState,
 *   server: CloudLinkedServer,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveState?: () => { session: CloudSessionState | null },
 *   onRefresh?: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runToggleLinkedServerPolicy({ state, session, server, storage = globalThis.localStorage, fetchImpl, getLiveState, onRefresh, onToast }) {
  if (state.busy) return;
  const actionSeq = (state.actionSeq += 1);
  state.busy = true;
  state.error = '';
  state.message = '';
  onRefresh?.();
  const stillSame = () => state.actionSeq === actionSeq && (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
  try {
    const updated = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => updateLinkedServer(
        session.serverOrigin,
        token,
        server.id,
        { allowAnyWisleUser: !server.allowAnyWisleUser },
        { fetchImpl },
      ),
    });
    if (!stillSame()) return;
    state.seq += 1;
    state.servers = state.servers.map((s) => (s.id === updated.id ? updated : s));
    state.message = `已切换「${updated.name}」为${updated.allowAnyWisleUser ? '允许所有 Wisle 用户' : '仅本人账号'}`;
    saveCachedLinkedServers({ officialOrigin: state.issuer || session.serverOrigin, officialUserId: String(session.user?.id || ''), servers: state.servers }, storage);
    onToast?.('服务器访问策略已更新', { tone: 'success' });
  } catch (error) {
    if (stillSame()) state.error = formatCloudUiError(error, '更新访问策略失败，请重试。');
  } finally {
    if (stillSame()) {
      state.busy = false;
      onRefresh?.();
    }
  }
}

/**
 * @param {{
 *   state: LinkedServersUiState,
 *   session: CloudSessionState,
 *   server: CloudLinkedServer,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveState?: () => { session: CloudSessionState | null },
 *   onRefresh?: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runRotateLinkedServerSecret({ state, session, server, storage = globalThis.localStorage, fetchImpl, getLiveState, onRefresh, onToast }) {
  if (state.busy) return;
  const actionSeq = (state.actionSeq += 1);
  state.busy = true;
  state.error = '';
  state.message = '';
  onRefresh?.();
  const stillSame = () => state.actionSeq === actionSeq && (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
  try {
    const receipt = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => rotateLinkedServerSecret(session.serverOrigin, token, server.id, { fetchImpl }),
    });
    if (!stillSame()) return;
    state.seq += 1;
    state.servers = state.servers.map((s) => (s.id === receipt.server.id ? receipt.server : s));
    state.secretResult = {
      serverId: receipt.server.id,
      serverName: receipt.server.name,
      oidcClientSecret: receipt.oidcClientSecret,
      oidcEnvSnippet: receipt.oidcEnvSnippet,
      copied: false,
    };
    state.message = `已重置「${receipt.server.name}」密钥，请更新自建服务器 .env 配置`;
    saveCachedLinkedServers({ officialOrigin: state.issuer || session.serverOrigin, officialUserId: String(session.user?.id || ''), servers: state.servers }, storage);
    onToast?.('服务器密钥已重置', { tone: 'success' });
  } catch (error) {
    if (stillSame()) state.error = formatCloudUiError(error, '重置服务器密钥失败，请重试。');
  } finally {
    if (stillSame()) {
      state.busy = false;
      onRefresh?.();
    }
  }
}

/**
 * @param {{
 *   state: LinkedServersUiState,
 *   session: CloudSessionState,
 *   server: CloudLinkedServer,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveState?: () => { session: CloudSessionState | null },
 *   onRefresh?: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runDeleteLinkedServer({ state, session, server, storage = globalThis.localStorage, fetchImpl, getLiveState, onRefresh, onToast }) {
  if (state.busy) return;
  const actionSeq = (state.actionSeq += 1);
  state.busy = true;
  state.error = '';
  state.message = '';
  onRefresh?.();
  const stillSame = () => state.actionSeq === actionSeq && (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
  try {
    await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => deleteLinkedServer(session.serverOrigin, token, server.id, { fetchImpl }),
    });
    if (!stillSame()) return;
    state.seq += 1;
    state.servers = state.servers.filter((s) => s.id !== server.id);
    if (state.secretResult?.serverId === server.id) state.secretResult = null;
    state.message = `已移除自建服务器「${server.name}」`;
    saveCachedLinkedServers({ officialOrigin: state.issuer || session.serverOrigin, officialUserId: String(session.user?.id || ''), servers: state.servers }, storage);
    onToast?.('自建服务器已移除', { tone: 'success' });
  } catch (error) {
    if (stillSame()) state.error = formatCloudUiError(error, '移除自建服务器失败，请重试。');
  } finally {
    if (stillSame()) {
      state.busy = false;
      onRefresh?.();
    }
  }
}

/**
 * Apply target node switch parameters onto `cloud-connect.js` form state.
 * @param {Record<string, any>} form
 * @param {{ mode: 'official' | 'self-hosted', serverOrigin: string, authorizeUrl: string }} prep
 */
export function applyLinkedSwitchForm(form, prep) {
  form.switchLoginOpen = true;
  form.serverKind = prep.mode;
  form.serverUrl = prep.serverOrigin;
  form.authKind = 'token';
  form.expanded = true;
  form.probeNote = '';
  form.error = '';
  form.providers = null;
  form.externalAuthUrl = prep.authorizeUrl;
}

/** @param {{ origin: string, label: string, storage: Storage | null | undefined, onDirectSwitch?: (s: CloudSessionState) => void | Promise<void>, onToast?: (m: string, o: { tone: string }) => void, toastMessage: string, state: LinkedServersUiState }} ctx */
function resolveDirectSavedOriginSwitch({ origin, label, storage, onDirectSwitch, onToast, toastMessage, state }) {
  if (typeof onDirectSwitch !== 'function' || !loadCloudSessionForOrigin(origin, storage)) return null;
  const activated = switchActiveCloudOrigin(origin, storage);
  if (!activated) return null;
  state.pendingSwitchUrl = '';
  state.pendingSwitchLabel = '';
  state.message = label ? `已切换到 ${label}` : '';
  onToast?.(toastMessage, { tone: 'success' });
  return Promise.resolve(onDirectSwitch(activated));
}

/** @param {{ state: LinkedServersUiState, storage: Storage | null | undefined, onDirectSwitch?: (s: CloudSessionState) => void | Promise<void>, onPrepareSwitch?: (p: { mode: 'official' | 'self-hosted', serverOrigin: string, authorizeUrl: string }) => void, onRefresh?: () => void, onToast?: (m: string, o: { tone: string }) => void }} ctx */
async function switchToOfficialNode({ state, storage, onDirectSwitch, onPrepareSwitch, onRefresh, onToast }) {
  const direct = resolveDirectSavedOriginSwitch({ origin: OFFICIAL_CLOUD_URL, label: '', storage, onDirectSwitch, onToast, toastMessage: '已切回官方云', state });
  if (direct) {
    await direct;
    onRefresh?.();
    return;
  }
  state.pendingSwitchUrl = '';
  state.pendingSwitchLabel = '';
  onToast?.('正在切回官方云登录页', { tone: 'info' });
  onPrepareSwitch?.({ mode: 'official', serverOrigin: '', authorizeUrl: '' });
}

/**
 * Initiate one-click switching between Official Cloud and a linked self-hosted node.
 * Uses saved multi-origin credentials directly when present without overwriting other origins.
 * @param {{ state: LinkedServersUiState, target: { mode: 'official' } | { mode: 'self-hosted', serverOrigin: string, oidcProviderId?: string, name?: string }, session?: CloudSessionState | null, storage?: Storage | null, getLiveState?: () => { session: CloudSessionState | null }, startExternalAuthImpl?: typeof startExternalAuth, fetchImpl?: typeof fetch, onOpenExternal?: (url: string) => { url: string, opened: boolean }, onDirectSwitch?: (s: CloudSessionState) => void | Promise<void>, onPrepareSwitch?: (prep: { mode: 'official' | 'self-hosted', serverOrigin: string, authorizeUrl: string }) => void, onRefresh?: () => void, onToast?: (msg: string, opts: { tone: string }) => void }} params
 */
export async function runSwitchLinkedNode({
  state, target, session = null, storage = globalThis.localStorage, getLiveState,
  startExternalAuthImpl = startExternalAuth, fetchImpl, onOpenExternal, onDirectSwitch, onPrepareSwitch, onRefresh, onToast,
}) {
  if (state.busy) return;
  state.secretResult = null; state.error = ''; state.message = '';
  if (target.mode === 'official') {
    await switchToOfficialNode({ state, storage, onDirectSwitch, onPrepareSwitch, onRefresh, onToast });
    return;
  }
  const actionSeq = (state.actionSeq += 1);
  state.busy = true;
  onRefresh?.();
  const stillSame = () => state.actionSeq === actionSeq && (!getLiveState || !session || isSameCloudSession(getLiveState()?.session, session));
  try {
    const cleanOrigin = validateLinkedServerOrigin(target.serverOrigin);
    const displayLabel = target.name || cleanOrigin;
    const direct = resolveDirectSavedOriginSwitch({ origin: cleanOrigin, label: displayLabel, storage, onDirectSwitch, onToast, toastMessage: `已切换到 ${displayLabel}`, state });
    if (direct) { await direct; return; }
    const started = await startExternalAuthImpl(cleanOrigin, normalizeProviderId(target.oidcProviderId), { clientId: 'wisle-mobile-web' }, { fetchImpl });
    if (!stillSame()) return;
    const launched = onOpenExternal ? onOpenExternal(started.authorizeUrl) : { url: normalizeSafeExternalHttpUrl(started.authorizeUrl), opened: false };
    state.pendingSwitchUrl = launched.url;
    state.pendingSwitchLabel = displayLabel;
    state.message = `已打开 ${displayLabel} 的授权页面，完成后请粘贴登录凭据`;
    onToast?.(launched.opened ? `已打开 ${displayLabel} 授权页` : '请点击下方链接完成服务器授权', { tone: 'info' });
    onPrepareSwitch?.({ mode: 'self-hosted', serverOrigin: cleanOrigin, authorizeUrl: launched.url });
  } catch (error) {
    if (stillSame()) state.error = formatCloudUiError(error, '切换自建服务器失败，请重试。');
  } finally {
    if (stillSame()) { state.busy = false; onRefresh?.(); }
  }
}
