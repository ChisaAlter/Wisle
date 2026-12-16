'use strict';

/**
 * Federated self-hosted Wisle-Cloud directory & one-click node switcher (`cloud-linked-servers.js`).
 *
 * Security invariants:
 * - Non-sensitive server directory cache (`cloud-linked-servers.json`) stores only public
 *   server metadata (`id`, `name`, `serverOrigin`, `oidcProviderId`, `oidcClientId`,
 *   `redirectUri`, `allowAnyWisleUser`, timestamps); plaintext `oidcClientSecret` and
 *   `oidcEnvSnippet` are returned once on create/rotate and never persisted to disk.
 * - Cleared on `signOut()` and guarded by constant-time active-session identity checks.
 */

const path = require('node:path');
const { atomicWriteFileSync, safeRemoveSync } = require('../../shared/fs-safe');
const { unwrapApiResponse } = require('./cloud-api');
const { guardedCloudFetch, isControlOriginSsrfError } = require('./control-origin-guard');
const {
  assertRegularWriteTarget,
  createCloudError,
  errorMessageOf,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
  readFileNoFollowSync,
} = require('./crypto-envelope');

const {
  CloudValidationError,
  buildLinkedServerUpdatePayload,
  normalizeLinkedServerItem: normalizeLinkedServerItemShared,
  normalizeOidcProviderId: normalizeOidcProviderIdShared,
  parseLinkedServerSecretReceipt: parseLinkedServerSecretReceiptShared,
  toFiniteMs,
  validateLinkedServerOrigin: validateLinkedServerOriginShared,
} = require('../../shared/cloud-validation.mjs');

const LINKED_SERVERS_CACHE_FILE = 'cloud-linked-servers.json';
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Execute a shared cloud validation helper and translate `CloudValidationError`
 * into a desktop `createCloudError`.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
function runCloudValidation(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof CloudValidationError) {
      throw createCloudError(error.code, error.message);
    }
    throw error;
  }
}
/**
 * Validate a strict federated server origin (`https:` or local/private `http:` without path/query/hash/credentials).
 * @param {unknown} rawOrigin
 * @returns {string}
 */
function validateLinkedServerOrigin(rawOrigin) {
  return runCloudValidation(() => validateLinkedServerOriginShared(rawOrigin));
}

/** @param {unknown} value @returns {string} */
function normalizeOidcProviderId(value) {
  return runCloudValidation(() => normalizeOidcProviderIdShared(value));
}

/**
 * Normalize a single non-sensitive linked-server directory record.
 * Deliberately strips any unexpected secret fields.
 * @param {unknown} raw
 * @returns {import('../../shared/cloud-validation.mjs').CloudLinkedServer}
 */
function normalizeLinkedServerItem(raw) {
  return runCloudValidation(() => normalizeLinkedServerItemShared(raw));
}

/** @param {unknown} data @param {string} fallbackIssuer */
function parseLinkedServerSecretReceipt(data, fallbackIssuer) {
  return runCloudValidation(() => parseLinkedServerSecretReceiptShared(data, fallbackIssuer));
}

/** @param {Record<string, unknown>} payload */
function buildUpdatePayload(payload) {
  return runCloudValidation(() => buildLinkedServerUpdatePayload(payload));
}

/**
 * Create main-process linked-servers operations orchestrator.
 * @param {{
 *   userDataDir: string,
 *   officialOrigin?: string,
 *   fetchImpl?: typeof fetch,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   getActiveSession: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<T>) => Promise<T>,
 *   setServer: (payload: { mode: 'official' | 'self-hosted', serverOrigin?: string, verify?: boolean }) => Promise<any>,
 *   signInOAuth: (opts?: { spaceId?: string }) => Promise<any>,
 *   signInExternalOAuth: (payload: { provider: string, serverOrigin?: string, spaceId?: string }) => Promise<any>,
 *   now?: () => number,
 * }} deps
 */
function createLinkedServersOps(deps) {
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const cachePath = path.join(path.resolve(deps.userDataDir), LINKED_SERVERS_CACHE_FILE);
  const defaultIssuer = deps.officialOrigin ? deps.officialOrigin : '';

  function captureSession() {
    const cur = deps.getActiveSession();
    if (!cur || typeof cur.accessToken !== 'string' || !cur.accessToken.trim()) {
      return null;
    }
    return {
      serverOrigin: cur.serverOrigin,
      userId: typeof cur.userId === 'string' && cur.userId ? cur.userId : null,
      ...(typeof deps.getSessionEpoch === 'function' ? { sessionEpoch: deps.getSessionEpoch() } : {}),
    };
  }

  /** @param {{ serverOrigin: string, userId: string | null, sessionEpoch?: number }} captured */
  function assertSameSession(captured) {
    const cur = deps.getActiveSession();
    if (
      !cur
      || typeof cur.accessToken !== 'string'
      || !cur.accessToken.trim()
      || cur.serverOrigin !== captured.serverOrigin
      || (captured.userId && cur.userId && cur.userId !== captured.userId)
      || (captured.sessionEpoch !== undefined && typeof deps.getSessionEpoch === 'function' && deps.getSessionEpoch() !== captured.sessionEpoch)
    ) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed before linked server operation completed');
    }
  }

  function requireSession() {
    const captured = captureSession();
    if (!captured) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in is required');
    }
    return captured;
  }

  /** @param {string | null} [expectedOfficialUserId] */
  function readCache(expectedOfficialUserId = null) {
    const empty = { officialOrigin: '', officialUserId: '', updatedAtMs: 0, servers: /** @type {ReturnType<typeof normalizeLinkedServerItem>[]} */ ([]) };
    const read = readFileNoFollowSync(cachePath);
    if (read.status !== 'ok' || !read.text) return empty;
    try {
      const parsed = JSON.parse(read.text);
      if (!isPlainObject(parsed) || !Array.isArray(parsed.servers)) return empty;
      const officialUserId = typeof parsed.officialUserId === 'string' ? parsed.officialUserId.trim() : '';
      if (expectedOfficialUserId && officialUserId && officialUserId !== expectedOfficialUserId) {
        safeRemoveSync(cachePath);
        return empty;
      }
      const servers = parsed.servers.map(normalizeLinkedServerItem);
      const cachedIssuer = typeof parsed.officialOrigin === 'string' && parsed.officialOrigin.trim()
        ? validateLinkedServerOrigin(parsed.officialOrigin)
        : '';
      return { officialOrigin: cachedIssuer, officialUserId, updatedAtMs: toFiniteMs(parsed.updatedAtMs), servers };
    } catch {
      return empty;
    }
  }

  /** @param {string} oidcIssuer @param {string | null | undefined} officialUserId @param {ReturnType<typeof normalizeLinkedServerItem>[]} servers */
  function writeCache(oidcIssuer, officialUserId, servers) {
    const cleanIssuer = oidcIssuer || defaultIssuer;
    const cleanUid = typeof officialUserId === 'string' ? officialUserId.trim() : '';
    const sanitized = servers.map(normalizeLinkedServerItem);
    assertRegularWriteTarget(cachePath);
    atomicWriteFileSync(
      cachePath,
      `${JSON.stringify({ version: 1, officialOrigin: cleanIssuer, officialUserId: cleanUid, updatedAtMs: now(), servers: sanitized }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  /** @type {Map<string, { mutationQueue: Promise<void>, activeMutations: number, mutationEpoch: number, inflightList: { key: string, promise: Promise<any> } | null }>} */
  const sessionStates = new Map();
  let clearEpoch = 0;

  /** @param {{ serverOrigin: string, userId: string | null }} captured */
  function sessionKeyOf(captured) {
    return `${captured.serverOrigin}|${captured.userId || ''}`;
  }

  /** @param {string} key */
  function getSessionState(key) {
    let entry = sessionStates.get(key);
    if (!entry) {
      entry = { mutationQueue: Promise.resolve(), activeMutations: 0, mutationEpoch: 0, inflightList: null };
      sessionStates.set(key, entry);
    }
    return entry;
  }

  function invalidateSessionLists() {
    clearEpoch += 1;
    for (const st of sessionStates.values()) {
      st.inflightList = null;
    }
  }

  /**
   * Serialize mutations per session epoch so mutations never resurrect deleted/updated cache
   * entries, while never waiting behind slow reads or other accounts' sessions.
   * @template T
   * @param {{ serverOrigin: string, userId: string | null, sessionEpoch?: number }} captured
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function serializeSessionMutation(captured, task) {
    const st = getSessionState(sessionKeyOf(captured));
    st.activeMutations += 1;
    st.mutationEpoch += 1;
    st.inflightList = null;
    const exec = async () => {
      try {
        return await task();
      } finally {
        st.mutationEpoch += 1;
        st.inflightList = null;
        st.activeMutations = Math.max(0, st.activeMutations - 1);
      }
    };
    const run = st.mutationQueue.then(exec, exec);
    st.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** @param {{ serverOrigin?: string, userId?: string | null }} [nextSession] */
  function reconcileAccountCache(nextSession) {
    if (!nextSession?.userId || !nextSession?.serverOrigin) return;
    const cached = readCache();
    const officialMatch = (defaultIssuer && nextSession.serverOrigin === defaultIssuer)
      || (cached.officialOrigin && nextSession.serverOrigin === cached.officialOrigin);
    if (officialMatch && cached.officialUserId && cached.officialUserId !== nextSession.userId) {
      invalidateSessionLists();
      safeRemoveSync(cachePath);
    }
  }

  /** @param {string} apiPath @param {{ method?: string, body?: unknown, allow404?: boolean, fallbackCode: string }} opts */
  async function requestLinkedApi(apiPath, opts) {
    const execute = async (/** @type {{ serverOrigin: string, accessToken: string }} */ session) => {
      const origin = normalizeServerOrigin(session.serverOrigin);
      const url = new URL(apiPath, origin).toString();
      /** @type {Record<string, string>} */
      const headers = {
        Accept: 'application/json',
        Authorization: `Bearer ${session.accessToken.trim()}`,
      };
      /** @type {string | undefined} */
      let bodyText;
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        bodyText = JSON.stringify(opts.body);
      }
      /** @type {Response} */
      let response;
      try {
        response = await guardedCloudFetch(url, {
          method: opts.method || 'GET',
          headers,
          body: bodyText,
        }, {
          fetchImpl,
          blockedOrigins: deps.blockedControlOrigins,
          lookupImpl: deps.lookupHost,
          timeoutMs: REQUEST_TIMEOUT_MS,
          label: 'Linked Server API',
        });
      } catch (error) {
        if (isControlOriginSsrfError(error)) throw error;
        const msg = errorMessageOf(error) || `无法连接到服务器 ${origin}`;
        throw createCloudError('SERVER_UNREACHABLE', `无法连接服务器 ${origin}：${msg}`);
      }
      if (opts.allow404 && response.status === 404) {
        return { notFound: true, data: null };
      }
      return { notFound: false, data: await unwrapApiResponse(response, opts.fallbackCode) };
    };

    if (typeof deps.withFreshAuth === 'function') {
      return await deps.withFreshAuth(execute);
    }
    const cur = deps.getActiveSession();
    if (!cur || typeof cur.accessToken !== 'string' || !cur.accessToken.trim()) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in is required');
    }
    return await execute(cur);
  }

  /** @param {{ serverOrigin: string, userId: string | null }} captured @param {boolean} notFound @param {any} data */
  function readFallbackListResult(captured, notFound, data) {
    const rawCached = readCache();
    const onOfficial = (defaultIssuer && captured.serverOrigin === defaultIssuer)
      || (rawCached.officialOrigin && captured.serverOrigin === rawCached.officialOrigin);
    const cached = onOfficial ? readCache(captured.userId) : rawCached;
    const oidcIssuer = cached.officialOrigin
      || (!notFound && typeof data?.oidcIssuer === 'string' && data.oidcIssuer.trim()
        ? validateLinkedServerOrigin(data.oidcIssuer)
        : defaultIssuer);
    return { ok: true, enabled: false, oidcIssuer, servers: cached.servers, cached: true };
  }

  /**
   * @param {{
   *   captured: { serverOrigin: string, userId: string | null, sessionEpoch?: number },
   *   notFound: boolean,
   *   data: any,
   *   startClearEpoch: number,
   *   listClearEpoch: number,
   *   startMutationEpoch: number,
   *   st: { mutationEpoch: number },
   * }} params
   */
  function finalizeListResponse({ captured, notFound, data, startClearEpoch, listClearEpoch, startMutationEpoch, st }) {
    if (!notFound && data?.enabled === true && Array.isArray(data?.servers)) {
      const oidcIssuer = typeof data.oidcIssuer === 'string' && data.oidcIssuer.trim()
        ? validateLinkedServerOrigin(data.oidcIssuer)
        : captured.serverOrigin;
      const servers = data.servers.map(normalizeLinkedServerItem);
      const stale = startClearEpoch !== clearEpoch || listClearEpoch !== clearEpoch || startMutationEpoch !== st.mutationEpoch;
      if (stale) {
        const latest = readCache(captured.userId);
        return {
          ok: true,
          enabled: true,
          oidcIssuer: latest.officialOrigin || oidcIssuer,
          servers: latest.servers,
          cached: false,
        };
      }
      writeCache(oidcIssuer, captured.userId, servers);
      return { ok: true, enabled: true, oidcIssuer, servers, cached: false };
    }
    return readFallbackListResult(captured, notFound, data);
  }

  async function listLinkedServers() {
    const startClearEpoch = clearEpoch;
    const captured = captureSession();
    if (!captured) {
      const cached = readCache();
      return {
        ok: true,
        enabled: false,
        oidcIssuer: cached.officialOrigin || defaultIssuer,
        servers: cached.servers,
        cached: true,
      };
    }
    const st = getSessionState(sessionKeyOf(captured));
    while (st.activeMutations > 0) {
      await st.mutationQueue;
      assertSameSession(captured);
    }
    const listClearEpoch = clearEpoch;
    const startMutationEpoch = st.mutationEpoch;
    const coalesceKey = `${captured.sessionEpoch ?? ''}|${captured.serverOrigin}|${captured.userId || ''}|${listClearEpoch}|${startMutationEpoch}`;
    if (st.inflightList && st.inflightList.key === coalesceKey) {
      return st.inflightList.promise;
    }
    const promise = (async () => {
      assertSameSession(captured);
      const { notFound, data } = await requestLinkedApi(
        '/api/v1/linked-servers',
        { method: 'GET', allow404: true, fallbackCode: 'LINKED_SERVERS_LIST_FAILED' },
      );
      assertSameSession(captured);
      return finalizeListResponse({ captured, notFound, data, startClearEpoch, listClearEpoch, startMutationEpoch, st });
    })().finally(() => {
      if (st.inflightList && st.inflightList.promise === promise) {
        st.inflightList = null;
      }
    });
    st.inflightList = { key: coalesceKey, promise };
    return promise;
  }

  /** @param {Record<string, any>} payload */
  async function createLinkedServer(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'createLinkedServer payload must be an object');
    }
    const name = normalizeNonEmptyId(payload.name, 'name', 80);
    const serverOrigin = validateLinkedServerOrigin(payload.serverOrigin);
    const oidcProviderId = normalizeOidcProviderId(payload.oidcProviderId);
    const serverId = typeof payload.serverId === 'string' && payload.serverId.trim()
      ? normalizeNonEmptyId(payload.serverId, 'serverId', 128)
      : (payload.serverId === null ? null : undefined);
    const startClearEpoch = clearEpoch;
    const captured = requireSession();
    return serializeSessionMutation(captured, async () => {
      assertSameSession(captured);
      const { data } = await requestLinkedApi(
        '/api/v1/linked-servers',
        {
          method: 'POST',
          body: {
            name,
            serverOrigin,
            ...(serverId !== undefined ? { serverId } : {}),
            oidcProviderId,
            allowAnyWisleUser: payload.allowAnyWisleUser === true,
          },
          fallbackCode: 'LINKED_SERVER_CREATE_FAILED',
        },
      );
      assertSameSession(captured);
      const receipt = parseLinkedServerSecretReceipt(data, captured.serverOrigin);
      if (startClearEpoch === clearEpoch) {
        const cached = readCache(captured.userId);
        const nextServers = cached.servers.filter((s) => s.id !== receipt.server.id).concat(receipt.server);
        writeCache(receipt.oidcIssuer, captured.userId, nextServers);
      }
      return { ok: true, ...receipt };
    });
  }

  /** @param {Record<string, any>} payload */
  async function updateLinkedServer(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'updateLinkedServer payload must be an object');
    }
    const id = normalizeNonEmptyId(payload.id, 'id', 128);
    const body = buildUpdatePayload(payload);
    const startClearEpoch = clearEpoch;
    const captured = requireSession();
    return serializeSessionMutation(captured, async () => {
      assertSameSession(captured);
      const { data } = await requestLinkedApi(
        `/api/v1/linked-servers/${encodeURIComponent(id)}`,
        { method: 'PATCH', body, fallbackCode: 'LINKED_SERVER_UPDATE_FAILED' },
      );
      assertSameSession(captured);
      if (!isPlainObject(data) || !data.server) {
        throw createCloudError('INVALID_RESPONSE', 'Linked server update response is missing server');
      }
      const server = normalizeLinkedServerItem(data.server);
      if (startClearEpoch === clearEpoch) {
        const cached = readCache(captured.userId);
        const exists = cached.servers.some((s) => s.id === server.id);
        const nextServers = exists
          ? cached.servers.map((s) => (s.id === server.id ? server : s))
          : cached.servers.concat(server);
        writeCache(cached.officialOrigin || captured.serverOrigin, captured.userId, nextServers);
      }
      return { ok: true, server };
    });
  }

  /** @param {{ id: string }} payload */
  async function rotateLinkedServerSecret(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'rotateLinkedServerSecret payload must be an object');
    }
    const id = normalizeNonEmptyId(payload.id, 'id', 128);
    const startClearEpoch = clearEpoch;
    const captured = requireSession();
    return serializeSessionMutation(captured, async () => {
      assertSameSession(captured);
      const { data } = await requestLinkedApi(
        `/api/v1/linked-servers/${encodeURIComponent(id)}/rotate-secret`,
        { method: 'POST', body: {}, fallbackCode: 'LINKED_SERVER_ROTATE_FAILED' },
      );
      assertSameSession(captured);
      const receipt = parseLinkedServerSecretReceipt(data, captured.serverOrigin);
      if (startClearEpoch === clearEpoch) {
        const cached = readCache(captured.userId);
        const exists = cached.servers.some((s) => s.id === receipt.server.id);
        const nextServers = exists
          ? cached.servers.map((s) => (s.id === receipt.server.id ? receipt.server : s))
          : cached.servers.concat(receipt.server);
        writeCache(receipt.oidcIssuer, captured.userId, nextServers);
      }
      return { ok: true, ...receipt };
    });
  }

  /** @param {{ id: string }} payload */
  async function deleteLinkedServer(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'deleteLinkedServer payload must be an object');
    }
    const id = normalizeNonEmptyId(payload.id, 'id', 128);
    const startClearEpoch = clearEpoch;
    const captured = requireSession();
    return serializeSessionMutation(captured, async () => {
      assertSameSession(captured);
      await requestLinkedApi(
        `/api/v1/linked-servers/${encodeURIComponent(id)}`,
        { method: 'DELETE', fallbackCode: 'LINKED_SERVER_DELETE_FAILED' },
      );
      assertSameSession(captured);
      if (startClearEpoch === clearEpoch) {
        const cached = readCache(captured.userId);
        writeCache(
          cached.officialOrigin || captured.serverOrigin,
          captured.userId,
          cached.servers.filter((s) => s.id !== id),
        );
      }
      return { ok: true, deleted: true, id };
    });
  }

  /** @param {{ mode?: 'official' | 'self-hosted', serverOrigin?: string, oidcProviderId?: string, spaceId?: string }} payload */
  async function switchLinkedServer(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'switchLinkedServer payload must be an object');
    }
    const spaceId = typeof payload.spaceId === 'string' && payload.spaceId.trim() ? payload.spaceId.trim() : undefined;
    if (payload.mode === 'official') {
      await deps.setServer({ mode: 'official', verify: false });
      return await deps.signInOAuth(spaceId ? { spaceId } : {});
    }
    const cleanOrigin = validateLinkedServerOrigin(payload.serverOrigin);
    const providerId = normalizeOidcProviderId(payload.oidcProviderId);
    await deps.setServer({ mode: 'self-hosted', serverOrigin: cleanOrigin, verify: false });
    return await deps.signInExternalOAuth({
      provider: providerId,
      serverOrigin: cleanOrigin,
      ...(spaceId ? { spaceId } : {}),
    });
  }

  function clearCache() {
    invalidateSessionLists();
    safeRemoveSync(cachePath);
  }

  return {
    clearCache,
    reconcileAccountCache,
    listLinkedServers,
    createLinkedServer,
    updateLinkedServer,
    rotateLinkedServerSecret,
    deleteLinkedServer,
    switchLinkedServer,
  };
}

module.exports = {
  createLinkedServersOps,
  normalizeLinkedServerItem,
  validateLinkedServerOrigin,
};
