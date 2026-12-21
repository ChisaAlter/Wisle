'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { guardedCloudFetch } = require('./control-origin-guard');
const {
  createCloudError,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
  resolveSafeStorage,
} = require('./crypto-envelope');
const {
  DEFAULT_MINT_MIN_TTL_SEC,
  OFFLINE_SECRET_CACHE_FILENAME,
  POSIX_ENV_REF_RE,
  DEFAULT_ROUTING_POLICY,
  providerMatchesEnvRef,
  parseCredentialRecordKey,
  selectOrderedCloudCredentials,
  normalizeCredentialMetadataItem,
  credentialHasEnvKey,
  cloneSecretEntry,
  normalizeUnsealedApiKey,
  normalizeBrokerTimings,
  buildUnsealRequestBody,
  buildUploadedSecretEntry,
  loadRoutingPoliciesFromDisk,
  saveRoutingPoliciesToDisk,
  matchesDesktopRecordKey,
  formatDesktopApiKeyRecord,
  synthesizeOfflineCatalogItems,
  isPermanentCredentialError,
  isTransientNetworkError,
  removeOfflineSecretSeal,
  readOfflineSecretSeal,
  writeOfflineSecretSeal,
  sanitizeInferenceCredential,
  readCloudApiJson,
  normalizeRoutingPolicy,
} = require('./credential-broker-helpers');

/**
 * Mode A Credential Broker & Decorator (`CloudBackedCredentialProvider`).
 *
 * - Requests short-lived OAuth `access_token`s with remaining TTL strictly `> 5min`
 *   from `/api/v1/credentials/:id/access-token`, caching them in memory and stripping
 *   all `refreshToken` fields so `pi-ai`'s 5-minute client refresh loop never runs.
 * - Disabling cloud sync deletes ONLY the encrypted cloud copy (`revokeUpstream=false`)
 *   and refuses upstream token revocation.
 * - Manages 3-tier routing policies (`personal > space > server_default`).
 */
class CloudBackedCredentialProvider {
  /**
   * @param {{
   *   getSession: () => { serverOrigin: string, accessToken: string, activeSpaceId?: string | null, userId?: string | null } | null,
   *   withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T>,
   *   fallbackProvider?: { getCredential?: (provider: string, opts?: any) => Promise<any> | any, getApiKey?: (provider: string) => Promise<any> | any } | null,
   *   userDataDir?: string,
   *   safeStorage?: import('./crypto-envelope').SafeStorageLike | null,
   *   getDeviceId?: () => string | null | undefined,
   *   fetchImpl?: typeof fetch,
   *   blockedControlOrigins?: string[] | (() => string[]),
   *   lookupHost?: (host: string, opts?: any) => Promise<any>,
   *   now?: () => number,
   *   minSafeTtlMs?: number,
   *   catalogTtlMs?: number,
   *   secretTtlMs?: number,
   *   offlineCacheTtlMs?: number,
   * }} options
   */
  constructor(options) {
    if (!options || typeof options.getSession !== 'function') {
      throw createCloudError('VALIDATION_ERROR', 'CloudBackedCredentialProvider requires getSession');
    }
    this.getSession = options.getSession;
    this.withFreshAuth = typeof options.withFreshAuth === 'function' ? options.withFreshAuth : null;
    this.fallbackProvider = options.fallbackProvider || null;
    this.safeStorage = resolveSafeStorage(options.safeStorage);
    this.getDeviceId = typeof options.getDeviceId === 'function' ? options.getDeviceId : null;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.blockedControlOrigins = options.blockedControlOrigins;
    this.lookupHost = options.lookupHost;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    const timings = normalizeBrokerTimings(options);
    this.minSafeTtlMs = timings.minSafeTtlMs;
    this.catalogTtlMs = timings.catalogTtlMs;
    this.secretTtlMs = timings.secretTtlMs;
    this.offlineCacheTtlMs = timings.offlineCacheTtlMs;
    const rawResolveRef = (/** @type {any} */ (options)).resolveRefValue;
    this.resolveExternalRef = typeof rawResolveRef === 'function'
      ? /** @type {(ref: string, opts?: any) => Promise<string | undefined> | string | undefined} */ (rawResolveRef)
      : null;
    const resolvedDir = typeof options.userDataDir === 'string' && options.userDataDir.trim()
      ? path.resolve(options.userDataDir.trim())
      : null;
    this.routingFilePath = resolvedDir ? path.join(resolvedDir, 'cloud-model-routing.json') : null;
    this.offlineSealFilePath = resolvedDir ? path.join(resolvedDir, OFFLINE_SECRET_CACHE_FILENAME) : null;

    /** @type {Map<string, ReturnType<typeof sanitizeInferenceCredential>>} */
    this.accessTokenCache = new Map();
    /** @type {Map<string, Promise<ReturnType<typeof sanitizeInferenceCredential>>>} */
    this.accessTokenInflight = new Map();
    this.accessTokenGeneration = 0;
    /** @type {Map<string, { items: Array<Record<string, any>>, expiresAtMs: number }>} */
    this.catalogCache = new Map();
    /** @type {Map<string, Promise<Array<Record<string, any>>>>} */
    this.catalogInflight = new Map();
    this.catalogGeneration = 0;
    /** @type {Map<string, import('./credential-broker-helpers').CachedApiKeySecret>} */
    this.syncedSecretCache = new Map();
    /** @type {Map<string, Promise<import('./credential-broker-helpers').CachedApiKeySecret>>} */
    this.unsealInflight = new Map();
    this.secretGeneration = 0;
    /** @type {string | null} */
    this.lastSessionScope = null;
    /** @type {string | null} */
    this.offlineSealLoadedScope = null;
    /** @type {Map<string, ReturnType<typeof normalizeRoutingPolicy>>} */
    this.routingPolicies = new Map();
    this.loadPersistedRouting();
  }

  loadPersistedRouting() { loadRoutingPoliciesFromDisk(this.routingFilePath, this.routingPolicies); }
  savePersistedRouting() { saveRoutingPoliciesToDisk(this.routingFilePath, this.routingPolicies); }

  /**
   * Read optional normalized session snapshot or `null` when signed out.
   * @returns {{ serverOrigin: string, accessToken: string, activeSpaceId: string | null, userId: string | null } | null}
   */
  getOptionalSession() {
    const session = this.getSession();
    if (!session || typeof session.accessToken !== 'string' || !session.accessToken.trim()) return null;
    return {
      serverOrigin: normalizeServerOrigin(session.serverOrigin),
      accessToken: session.accessToken,
      activeSpaceId: typeof session.activeSpaceId === 'string' && session.activeSpaceId.trim() ? session.activeSpaceId.trim() : null,
      userId: typeof session.userId === 'string' && session.userId.trim() ? session.userId.trim() : null,
    };
  }

  /**
   * Return active authenticated cloud session or throw `CLOUD_NOT_SIGNED_IN`.
   * @returns {{ serverOrigin: string, accessToken: string, activeSpaceId: string | null, userId: string | null }}
   */
  requireSession() {
    const session = this.getOptionalSession();
    if (!session) throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud session is required');
    return session;
  }

  /**
   * Isolate secret caches across account/origin switches without wiping on silent token refresh.
   * @param {{ serverOrigin: string, accessToken: string, userId: string | null }} session
   * @returns {string}
   */
  reconcileSessionScope(session) {
    const scope = session.userId
      ? `${session.serverOrigin}\0u:${session.userId}`
      : `${session.serverOrigin}\0t:${crypto.createHash('sha256').update(session.accessToken).digest('hex')}`;
    if (this.lastSessionScope !== null && this.lastSessionScope !== scope) {
      this.accessTokenGeneration += 1;
      this.accessTokenCache.clear();
      this.accessTokenInflight.clear();
      this.wipeOfflineCache('session-scope-changed');
      this.invalidateCatalogCache();
    }
    this.lastSessionScope = scope;
    return scope;
  }

  /** Hydrate DPAPI-sealed offline API-key secrets once per `[serverOrigin, userId]` scope. @param {{ serverOrigin: string, userId: string | null }} session */
  hydrateOfflineCacheIfNeeded(session) {
    if (!session.userId || !this.offlineSealFilePath) return;
    const scopeKey = `${session.serverOrigin}\0u:${session.userId}`;
    if (this.offlineSealLoadedScope === scopeKey) return;
    this.offlineSealLoadedScope = scopeKey;
    const loaded = readOfflineSecretSeal({
      filePath: this.offlineSealFilePath, safeStorage: this.safeStorage,
      serverOrigin: session.serverOrigin, userId: session.userId, nowMs: this.now(),
    });
    for (const [id, entry] of loaded.entries.entries()) {
      if (!this.syncedSecretCache.has(id)) this.syncedSecretCache.set(id, entry);
    }
  }

  /** Persist API-key secrets via `dpapi-safeStorage-v1` bound to `[serverOrigin, userId]` (RAM-only if unavailable). @param {{ serverOrigin: string, userId: string | null } | null} session */
  persistOfflineSecretCache(session) {
    if (!session || !session.userId || !this.offlineSealFilePath) return;
    writeOfflineSecretSeal({
      filePath: this.offlineSealFilePath, safeStorage: this.safeStorage,
      serverOrigin: session.serverOrigin, userId: session.userId, entries: this.syncedSecretCache, nowMs: this.now(),
    });
  }

  /** @param {string} apiPath @param {{ method?: string, body?: unknown, fallbackCode?: string, signal?: AbortSignal }} [reqOptions] @returns {Promise<any>} */
  async apiJson(apiPath, reqOptions = {}) {
    const execute = async (/** @type {{ serverOrigin: string, accessToken: string }} */ session) => {
      const url = new URL(apiPath, normalizeServerOrigin(session.serverOrigin)).toString();
      /** @type {Record<string, string>} */
      const headers = { Accept: 'application/json', Authorization: `Bearer ${session.accessToken}` };
      /** @type {string | undefined} */
      let bodyText;
      if (reqOptions.body !== undefined) { headers['Content-Type'] = 'application/json'; bodyText = JSON.stringify(reqOptions.body); }
      const response = await guardedCloudFetch(url, {
        method: reqOptions.method || 'GET', headers, body: bodyText, ...(reqOptions.signal ? { signal: reqOptions.signal } : {}),
      }, { fetchImpl: this.fetchImpl, blockedOrigins: this.blockedControlOrigins, lookupImpl: this.lookupHost, label: 'Credential Broker API' });
      return await readCloudApiJson(response, reqOptions.fallbackCode || 'CLOUD_API_FAILED');
    };
    return this.withFreshAuth ? await this.withFreshAuth(execute) : await execute(this.requireSession());
  }

  /** @param {string} requestedSpaceId @returns {string | null} */
  buildCatalogCacheKey(requestedSpaceId) {
    const session = this.getOptionalSession();
    if (!session) return null;
    const tokenHash = crypto.createHash('sha256').update(session.accessToken).digest('hex');
    return `${session.serverOrigin}\0${requestedSpaceId}\0${session.activeSpaceId || ''}\0${tokenHash}`;
  }

  invalidateCatalogCache() { this.catalogGeneration += 1; this.catalogCache.clear(); this.catalogInflight.clear(); }

  /** Mint or reuse short-lived OAuth access token with remaining TTL `> 5min` (singleflight, strips `refreshToken`). @param {string} credentialId @param {{ minTtlSec?: number, forceRefresh?: boolean }} [opts] */
  async getAccessToken(credentialId, opts = {}) {
    const cleanId = normalizeNonEmptyId(credentialId, 'credentialId', 256);
    const cached = this.accessTokenCache.get(cleanId);
    if (!opts.forceRefresh && cached && (cached.expiresAtMs - this.now()) > this.minSafeTtlMs) return { ...cached };

    const requestedMinSec = Number.isFinite(opts.minTtlSec)
      ? Math.max(Math.ceil(this.minSafeTtlMs / 1000) + 1, Math.trunc(Number(opts.minTtlSec)))
      : DEFAULT_MINT_MIN_TTL_SEC;
    const inflightKey = `${cleanId}\0${requestedMinSec}`;
    if (!opts.forceRefresh) {
      const existing = this.accessTokenInflight.get(inflightKey);
      if (existing) return { ...(await existing) };
    }

    const generation = this.accessTokenGeneration;
    const mintPromise = (async () => {
      const minted = await this.apiJson(`/api/v1/credentials/${encodeURIComponent(cleanId)}/access-token`, {
        method: 'POST', body: { minTtlSec: requestedMinSec }, fallbackCode: 'CREDENTIAL_MINT_FAILED',
      });
      const sanitized = sanitizeInferenceCredential(minted);
      if ((sanitized.expiresAtMs - this.now()) <= this.minSafeTtlMs) {
        throw createCloudError('CREDENTIAL_TTL_TOO_SHORT', 'Brokered OAuth access token TTL does not exceed 5-minute safety margin');
      }
      if (generation === this.accessTokenGeneration) this.accessTokenCache.set(cleanId, sanitized);
      return sanitized;
    })();

    if (!opts.forceRefresh) this.accessTokenInflight.set(inflightKey, mintPromise);
    try {
      return { ...(await mintPromise) };
    } finally {
      if (this.accessTokenInflight.get(inflightKey) === mintPromise) this.accessTokenInflight.delete(inflightKey);
    }
  }

  /**
   * Execute a remote `/unseal` request and update or evict local caches fail-closed.
   * @param {{ cleanId: string, session: { serverOrigin: string, userId: string | null }, scopeKey: string, generation: number, opts: Record<string, any>, offlineBackup: import('./credential-broker-helpers').CachedApiKeySecret | null }} ctx
   */
  async executeRemoteUnseal({ cleanId, session, scopeKey, generation, opts, offlineBackup }) {
    const reqBody = buildUnsealRequestBody(opts, this.getDeviceId);
    try {
      const raw = await this.apiJson(`/api/v1/credentials/${encodeURIComponent(cleanId)}/unseal`, {
        method: 'POST',
        body: reqBody,
        signal: opts.signal,
        fallbackCode: 'CREDENTIAL_UNSEAL_FAILED',
      });
      const entry = normalizeUnsealedApiKey(raw, cleanId, opts.metadata, this.now(), this.secretTtlMs, this.offlineCacheTtlMs);
      if (generation === this.secretGeneration && this.lastSessionScope === scopeKey) {
        this.syncedSecretCache.set(cleanId, entry);
        this.persistOfflineSecretCache(session);
      }
      return entry;
    } catch (error) {
      if (isPermanentCredentialError(error)) {
        this.syncedSecretCache.delete(cleanId);
        this.persistOfflineSecretCache(session);
        throw error;
      }
      const canUseOffline = !opts.signal?.aborted
        && isTransientNetworkError(error)
        && offlineBackup
        && offlineBackup.offlineExpiresAtMs > this.now()
        && generation === this.secretGeneration;
      if (canUseOffline) return offlineBackup;
      throw error;
    }
  }

  /**
   * Unseal a static `api_key` credential via `POST /api/v1/credentials/:id/unseal`
   * with singleflight coalescing, bounded-TTL RAM cache, and optional DPAPI offline
   * sealing (`cloud-synced-secrets.seal`, bound to `[serverOrigin, userId]`).
   * Degrades strictly to volatile RAM-only when `safeStorage` is unavailable.
   * @param {string} credentialId
   * @param {{ spaceId?: string | null, deviceId?: string | null, signal?: AbortSignal, forceRefresh?: boolean, metadata?: Record<string, any> | null }} [opts]
   */
  async unsealApiKey(credentialId, opts = {}) {
    const cleanId = normalizeNonEmptyId(credentialId, 'credentialId', 256);
    const session = this.requireSession();
    const scopeKey = this.reconcileSessionScope(session);
    this.hydrateOfflineCacheIfNeeded(session);

    const currentMs = this.now();
    const cached = this.syncedSecretCache.get(cleanId) || null;
    if (!opts.forceRefresh && cached && cached.expiresAtMs > currentMs) return cloneSecretEntry(cached);
    const offlineBackup = cached && cached.offlineExpiresAtMs > currentMs ? cached : null;
    const canCoalesce = !opts.forceRefresh && !opts.signal;
    const inflightKey = `${scopeKey}\0${cleanId}`;
    if (canCoalesce && this.unsealInflight.has(inflightKey)) {
      return cloneSecretEntry(await /** @type {Promise<import('./credential-broker-helpers').CachedApiKeySecret>} */ (this.unsealInflight.get(inflightKey)));
    }

    const generation = this.secretGeneration;
    const unsealPromise = this.executeRemoteUnseal({ cleanId, session, scopeKey, generation, opts, offlineBackup });
    if (canCoalesce) this.unsealInflight.set(inflightKey, unsealPromise);
    try {
      return cloneSecretEntry(await unsealPromise);
    } finally {
      if (this.unsealInflight.get(inflightKey) === unsealPromise) this.unsealInflight.delete(inflightKey);
    }
  }

  /**
   * Resolve an `api_key` credential secret via RAM cache, offline seal, or `/unseal`,
   * returning `null` on failure so multi-tier lookup can fall through cleanly.
   * @param {Record<string, any>} item
   * @param {{ spaceId?: string | null }} [opts]
   */
  async resolveApiKeySecret(item, opts = {}) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) return null;
    try {
      return await this.unsealApiKey(item.id.trim(), { spaceId: opts.spaceId ?? item.spaceId ?? null, metadata: item });
    } catch {
      return null;
    }
  }

  /** @param {{ credentialId?: string, provider: string, minTtlSec?: number }} request */
  async resolveForInference(request) {
    if (request && typeof request.credentialId === 'string' && request.credentialId.trim()) {
      return await this.getAccessToken(request.credentialId.trim(), { minTtlSec: request.minTtlSec });
    }
    if (this.fallbackProvider && typeof this.fallbackProvider.getCredential === 'function') {
      return await this.fallbackProvider.getCredential(request.provider, request);
    }
    if (this.fallbackProvider && typeof this.fallbackProvider.getApiKey === 'function') {
      return { provider: request.provider, apiKey: await this.fallbackProvider.getApiKey(request.provider), source: 'local-fallback' };
    }
    throw createCloudError('CREDENTIAL_NOT_FOUND', `No credential available for provider: ${String(request?.provider || '')}`);
  }

  /** @param {string | null} cacheKey @returns {Array<Record<string, any>> | null} */
  readCachedCatalog(cacheKey) {
    if (!cacheKey || this.catalogTtlMs <= 0) return null;
    const cached = this.catalogCache.get(cacheKey);
    if (!cached) return null;
    if (cached.expiresAtMs > this.now()) return cached.items;
    this.catalogCache.delete(cacheKey);
    return null;
  }

  /** @param {string | null} cacheKey @param {string} requestedSpaceId @param {number} generation @param {Array<Record<string, any>>} items */
  writeCachedCatalog(cacheKey, requestedSpaceId, generation, items) {
    if (!cacheKey || this.catalogTtlMs <= 0 || generation !== this.catalogGeneration) return;
    const expiresAtMs = this.now() + this.catalogTtlMs;
    const snapshot = [...items];
    this.catalogCache.set(cacheKey, { items: snapshot, expiresAtMs });
    const postFetchKey = this.buildCatalogCacheKey(requestedSpaceId);
    if (postFetchKey && postFetchKey !== cacheKey) this.catalogCache.set(postFetchKey, { items: snapshot, expiresAtMs });
  }

  /** List synced credential metadata (TTL cached + singleflight; never returns secrets). @param {{ spaceId?: string, forceRefresh?: boolean }} [opts] */
  async listSyncedCredentials(opts = {}) {
    const requestedSpaceId = typeof opts?.spaceId === 'string' && opts.spaceId.trim() ? opts.spaceId.trim() : '';
    const cacheKey = this.buildCatalogCacheKey(requestedSpaceId);
    const useCache = Boolean(cacheKey && !opts?.forceRefresh);
    if (useCache) {
      const cachedItems = this.readCachedCatalog(cacheKey);
      if (cachedItems) return { items: [...cachedItems], routingPolicy: this.getModelRouting(opts?.spaceId) };
      const existingInflight = this.catalogInflight.get(/** @type {string} */ (cacheKey));
      if (existingInflight) return { items: [...(await existingInflight)], routingPolicy: this.getModelRouting(opts?.spaceId) };
    }

    const query = requestedSpaceId ? `?spaceId=${encodeURIComponent(requestedSpaceId)}` : '';
    const generation = this.catalogGeneration;
    /** @type {Promise<Array<Record<string, any>>>} */
    const fetchPromise = (async () => {
      const data = await this.apiJson(`/api/v1/credentials${query}`, { method: 'GET', fallbackCode: 'CREDENTIAL_LIST_FAILED' });
      const rawItems = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
      const items = rawItems.map(normalizeCredentialMetadataItem);
      this.writeCachedCatalog(cacheKey, requestedSpaceId, generation, items);
      return items;
    })();

    if (useCache) this.catalogInflight.set(/** @type {string} */ (cacheKey), fetchPromise);
    try {
      return { items: [...(await fetchPromise)], routingPolicy: this.getModelRouting(opts?.spaceId) };
    } finally {
      if (cacheKey && this.catalogInflight.get(cacheKey) === fetchPromise) this.catalogInflight.delete(cacheKey);
    }
  }

  /**
   * Upload encrypted credential material to Wisle-Cloud when sync is enabled.
   * @param {Record<string, any>} payload
   * @param {string} provider
   * @param {string | null} effectiveSpaceId
   */
  async uploadSyncedCredential(payload, provider, effectiveSpaceId) {
    if (!isPlainObject(payload.secret)) {
      throw createCloudError('VALIDATION_ERROR', 'Enabling credential sync requires secret object');
    }
    const authKind = typeof payload.secret.refreshToken === 'string' && payload.secret.refreshToken.trim() ? 'oauth' : 'api_key';
    const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : `${provider} (${payload.scope})`;
    const credentialId = typeof payload.credentialId === 'string' && payload.credentialId.trim() ? payload.credentialId.trim() : undefined;
    const modelPattern = typeof payload.modelPattern === 'string' && payload.modelPattern.trim() ? payload.modelPattern.trim() : undefined;
    const meta = await this.apiJson('/api/v1/credentials', {
      method: 'POST',
      body: { id: credentialId, scope: payload.scope, spaceId: effectiveSpaceId, provider, modelPattern, authKind, label, secret: payload.secret },
      fallbackCode: 'CREDENTIAL_SYNC_FAILED',
    });
    if (authKind === 'api_key' && meta && typeof meta.id === 'string') {
      const active = this.getOptionalSession();
      if (active) this.reconcileSessionScope(active);
      this.syncedSecretCache.set(meta.id, buildUploadedSecretEntry({
        payload, meta, provider, effectiveSpaceId, nowMs: this.now(), secretTtlMs: this.secretTtlMs, offlineCacheTtlMs: this.offlineCacheTtlMs,
      }));
      this.persistOfflineSecretCache(active);
    }
    this.invalidateCatalogCache();
    return { enabled: true, revokedUpstream: false, credential: meta };
  }

  /** @param {string} targetId */
  evictOAuthToken(targetId) {
    this.accessTokenCache.delete(targetId);
    this.accessTokenGeneration += 1;
    for (const key of this.accessTokenInflight.keys()) {
      if (key.startsWith(`${targetId}\0`)) this.accessTokenInflight.delete(key);
    }
  }

  /** Delete ONLY cloud-side encrypted credentials (`revokeUpstream=false`). @param {Record<string, any>} payload @param {string} provider @param {string | null} effectiveSpaceId */
  async deleteSyncedCredentials(payload, provider, effectiveSpaceId) {
    /** @type {string[]} */
    const deletedIds = [];
    if (typeof payload.credentialId === 'string' && payload.credentialId.trim()) {
      const targetId = payload.credentialId.trim();
      await this.apiJson(`/api/v1/credentials/${encodeURIComponent(targetId)}?revokeUpstream=false`, { method: 'DELETE', fallbackCode: 'CREDENTIAL_UNSYNC_FAILED' });
      this.evictOAuthToken(targetId);
      this.wipeOfflineCache('unsync');
      this.invalidateCatalogCache();
      deletedIds.push(targetId);
      return { enabled: false, revokedUpstream: false, deletedIds };
    }
    const list = await this.listSyncedCredentials({ spaceId: effectiveSpaceId || undefined, forceRefresh: true });
    for (const item of list.items) {
      const matchesScope = item.scope === payload.scope && (payload.scope === 'personal' || item.spaceId === effectiveSpaceId);
      if (item.provider === provider && matchesScope && typeof item.id === 'string') {
        await this.apiJson(`/api/v1/credentials/${encodeURIComponent(item.id)}?revokeUpstream=false`, { method: 'DELETE', fallbackCode: 'CREDENTIAL_UNSYNC_FAILED' });
        this.evictOAuthToken(item.id);
        deletedIds.push(item.id);
      }
    }
    if (deletedIds.length > 0) this.wipeOfflineCache('unsync');
    this.invalidateCatalogCache();
    return { enabled: false, revokedUpstream: false, deletedIds };
  }

  /** Enable or disable cloud credential sync (unsync enforces `revokeUpstream=false`). @param {{ provider: string, scope: 'personal' | 'space', enabled: boolean, spaceId?: string | null, credentialId?: string, label?: string, modelPattern?: string, secret?: Record<string, any>, revokeUpstream?: false }} payload */
  async setCredentialSync(payload) {
    if (!isPlainObject(payload)) throw createCloudError('VALIDATION_ERROR', 'setCredentialSync payload must be an object');
    const provider = normalizeNonEmptyId(payload.provider, 'provider', 128);
    if (payload.scope !== 'personal' && payload.scope !== 'space') throw createCloudError('VALIDATION_ERROR', 'scope must be personal or space');
    if (typeof payload.enabled !== 'boolean') throw createCloudError('VALIDATION_ERROR', 'enabled must be a boolean');
    if (payload.revokeUpstream !== undefined && payload.revokeUpstream !== false) {
      throw createCloudError('FORBIDDEN_UPSTREAM_REVOKE', 'Disabling cloud sync must only clear cloud ciphertext and never revoke upstream OAuth credentials');
    }
    const session = this.requireSession();
    const effectiveSpaceId = payload.scope === 'space'
      ? normalizeNonEmptyId(payload.enabled ? payload.spaceId : (payload.spaceId || session.activeSpaceId), 'spaceId', 256)
      : null;
    return payload.enabled
      ? await this.uploadSyncedCredential(payload, provider, effectiveSpaceId)
      : await this.deleteSyncedCredentials(payload, provider, effectiveSpaceId);
  }

  /** @param {string | null} [spaceId] */
  getModelRouting(spaceId = null) {
    const key = typeof spaceId === 'string' && spaceId.trim() ? spaceId.trim() : '__default__';
    const existing = this.routingPolicies.get(key) || this.routingPolicies.get('__default__') || DEFAULT_ROUTING_POLICY;
    return {
      spaceId: key === '__default__' ? null : key,
      tierOrder: [...existing.tierOrder],
      blockServerFallback: existing.blockServerFallback,
      preferredProvider: existing.preferredProvider,
      preferredModel: existing.preferredModel,
    };
  }

  /** @param {{ spaceId?: string | null, policy: Record<string, any> }} payload */
  setModelRouting(payload) {
    if (!isPlainObject(payload)) throw createCloudError('VALIDATION_ERROR', 'setModelRouting payload must be an object');
    const key = typeof payload.spaceId === 'string' && payload.spaceId.trim() ? payload.spaceId.trim() : '__default__';
    this.routingPolicies.set(key, normalizeRoutingPolicy(payload.policy));
    this.savePersistedRouting();
    this.invalidateCatalogCache();
    return this.getModelRouting(key === '__default__' ? null : key);
  }

  /** @param {{ spaceId?: string, provider: string, model: string }} query */
  async resolveModelRoute(query) {
    const spaceId = query?.spaceId?.trim() || this.requireSession().activeSpaceId || undefined;
    const policy = this.getModelRouting(spaceId);
    const resolved = await this.apiJson('/api/v1/model-routes/resolve', {
      method: 'POST',
      body: {
        spaceId,
        provider: normalizeNonEmptyId(query?.provider, 'provider', 128),
        model: normalizeNonEmptyId(query?.model, 'model', 128),
        blockServerFallback: policy.blockServerFallback,
      },
      fallbackCode: 'MODEL_ROUTE_FAILED',
    });
    if (resolved.source === 'server_default' && policy.blockServerFallback) {
      throw createCloudError('MODEL_FALLBACK_BLOCKED', 'Server default is disabled for this space');
    }
    return { ...resolved, policy };
  }

  /**
   * Safely list active synced credential metadata when signed in, falling back to
   * unexpired DPAPI-sealed offline metadata on transient network outages only.
   * @param {string | null} [spaceId]
   */
  async safeListActiveCredentials(spaceId = null) {
    const session = this.getOptionalSession();
    if (!session) return null;
    this.reconcileSessionScope(session);
    const effectiveSpaceId = spaceId || session.activeSpaceId || undefined;
    try {
      const listed = await this.listSyncedCredentials({ spaceId: effectiveSpaceId });
      return {
        spaceId: effectiveSpaceId || null,
        items: Array.isArray(listed.items) ? listed.items : [],
        routingPolicy: listed.routingPolicy || this.getModelRouting(effectiveSpaceId || null),
      };
    } catch (error) {
      if (isTransientNetworkError(error)) {
        this.hydrateOfflineCacheIfNeeded(session);
        const offlineItems = synthesizeOfflineCatalogItems(this.syncedSecretCache, this.now());
        if (offlineItems.length > 0) {
          return {
            spaceId: effectiveSpaceId || null,
            items: offlineItems,
            routingPolicy: this.getModelRouting(effectiveSpaceId || null),
          };
        }
      }
      return null;
    }
  }

  /**
   * Mode A `resolve-ref`: resolve a synced environment variable reference when present.
   * Matches non-secret `envKeys` metadata and provider mappings BEFORE triggering `unsealApiKey`.
   * @param {string} ref
   * @param {{ spaceId?: string | null }} [opts]
   */
  async resolveDesktopRef(ref, opts = {}) {
    if (typeof ref !== 'string' || !POSIX_ENV_REF_RE.test(ref)) return { ok: true, hit: false };
    const listed = await this.safeListActiveCredentials(opts.spaceId ?? null);
    if (!listed) return { ok: true, hit: false };

    const matchingItems = selectOrderedCloudCredentials(
      listed.items,
      listed.routingPolicy,
      listed.spaceId,
      (item) => {
        if (item.authKind === 'oauth') return false;
        const cached = typeof item.id === 'string' ? this.syncedSecretCache.get(item.id) : null;
        return Boolean(
          credentialHasEnvKey(item, ref)
          || (cached?.env && typeof cached.env[ref] === 'string')
          || providerMatchesEnvRef(item.provider, ref),
        );
      },
    );
    for (const item of matchingItems) {
      const secret = await this.resolveApiKeySecret(item, { spaceId: listed.spaceId });
      if (secret?.env && typeof secret.env[ref] === 'string' && secret.env[ref]) {
        return { ok: true, hit: true, value: secret.env[ref], source: 'cloud-sync' };
      }
      if (secret?.apiKey && providerMatchesEnvRef(item.provider, ref)) {
        return { ok: true, hit: true, value: secret.apiKey, source: 'cloud-sync' };
      }
    }
    if (this.resolveExternalRef) {
      const resolved = await Promise.resolve(this.resolveExternalRef(ref, opts)).catch(() => undefined);
      if (typeof resolved === 'string' && resolved.length > 0) {
        return { ok: true, hit: true, value: resolved, source: 'cloud-sync' };
      }
    }
    return { ok: true, hit: false };
  }

  /**
   * Mode A `describe-ref`: return masked sync metadata for a credential reference without exposing secrets.
   * @param {string} ref
   * @param {{ spaceId?: string | null }} [opts]
   */
  async describeDesktopRef(ref, opts = {}) {
    if (typeof ref !== 'string' || !POSIX_ENV_REF_RE.test(ref)) return { ok: true, hit: false };
    const listed = await this.safeListActiveCredentials(opts.spaceId ?? null);
    if (!listed) return { ok: true, hit: false };

    const matched = selectOrderedCloudCredentials(
      listed.items,
      listed.routingPolicy,
      listed.spaceId,
      (item) => item.authKind === 'api_key' && (credentialHasEnvKey(item, ref) || providerMatchesEnvRef(item.provider, ref)),
    )[0];
    if (!matched) return { ok: true, hit: false };
    return {
      ok: true,
      hit: true,
      configured: true,
      source: 'cloud-sync',
      writable: false,
      ...(typeof matched.maskedPreview === 'string' && matched.maskedPreview ? { masked: matched.maskedPreview } : {}),
    };
  }

  /**
   * Mode A `read-record`: read a Harness credential record (`llm-pi-ai/<provider>`, `<id>`, or MCP `envKeys`).
   * OAuth records mint a short-lived `access` + `expires` (`> 5min`, no `refreshToken`);
   * static `api_key` records read from RAM / offline seal or trigger singleflight `unsealApiKey`.
   * @param {string} key
   * @param {{ spaceId?: string | null }} [opts]
   */
  async readDesktopRecord(key, opts = {}) {
    const parsed = parseCredentialRecordKey(key);
    if (!parsed) return { ok: true, hit: false };
    const listed = await this.safeListActiveCredentials(opts.spaceId ?? null);
    if (!listed) return { ok: true, hit: false };

    const idLower = parsed.id.toLowerCase();
    const candidates = selectOrderedCloudCredentials(
      listed.items, listed.routingPolicy, listed.spaceId,
      (item) => matchesDesktopRecordKey(item, parsed, idLower),
    );
    for (const item of candidates) {
      if (item.authKind === 'oauth' && typeof item.id === 'string') {
        try {
          const minted = await this.getAccessToken(item.id);
          if ((minted.expiresAtMs - this.now()) <= this.minSafeTtlMs) continue;
          return {
            ok: true, hit: true, source: 'cloud-sync',
            record: { kind: 'grant', payload: { type: 'oauth', access: minted.accessToken, expires: minted.expiresAtMs } },
          };
        } catch {
          continue;
        }
      }
      if (item.authKind === 'api_key' && typeof item.id === 'string') {
        const formatted = formatDesktopApiKeyRecord(await this.resolveApiKeySecret(item, { spaceId: listed.spaceId }));
        if (formatted) return formatted;
      }
    }
    return { ok: true, hit: false };
  }

  /** @param {{ spaceId?: string | null }} [opts] */
  async listDesktopRecords(opts = {}) {
    const listed = await this.safeListActiveCredentials(opts.spaceId ?? null);
    if (!listed) return { ok: true, hit: false, records: [] };
    const ordered = selectOrderedCloudCredentials(
      listed.items, listed.routingPolicy, listed.spaceId,
      (item) => typeof item.provider === 'string' && item.provider.trim().length > 0,
    );
    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {Array<{ key: string, kind: 'grant' | 'api-key', source: 'cloud-sync' }>} */
    const records = [];
    for (const item of ordered) {
      const recordKey = `llm-pi-ai/${String(item.provider).trim().toLowerCase()}`;
      if (seenKeys.has(recordKey)) continue;
      seenKeys.add(recordKey);
      records.push({ key: recordKey, kind: item.authKind === 'oauth' ? 'grant' : 'api-key', source: 'cloud-sync' });
    }
    return { ok: true, hit: records.length > 0, records };
  }

  /** Dispatch internal desktop control requests (`POST /desktop/cloud-credentials`). @param {{ action: string, ref?: string, key?: string, spaceId?: string | null }} request @param {{ spaceId?: string | null }} [defaultOpts] */
  async handleDesktopControlRequest(request, defaultOpts = {}) {
    const opts = { spaceId: request?.spaceId ?? defaultOpts?.spaceId ?? null };
    switch (request?.action) {
      case 'resolve-ref': return await this.resolveDesktopRef(String(request.ref || ''), opts);
      case 'describe-ref': return await this.describeDesktopRef(String(request.ref || ''), opts);
      case 'read-record': return await this.readDesktopRecord(String(request.key || ''), opts);
      case 'list-records': return await this.listDesktopRecords(opts);
      default: throw createCloudError('VALIDATION_ERROR', `Unsupported cloud credential action: ${String(request?.action || '')}`);
    }
  }

  /**
   * Atomically wipe in-memory unsealed API keys, in-flight unseal promises, and the
   * DPAPI-sealed offline cache file (`cloud-synced-secrets.seal`).
   * Safe to invoke on sign-out, unsync, account/origin switch, `tombstone`/`foreign`/`stopped`,
   * `credential.revoked`, and `authEpochFence` bump.
   * @param {string} [reason]
   */
  wipeOfflineCache(reason = 'manual') {
    this.secretGeneration += 1;
    this.syncedSecretCache.clear();
    this.unsealInflight.clear();
    this.offlineSealLoadedScope = null;
    const wiped = removeOfflineSecretSeal(this.offlineSealFilePath);
    return { ok: true, wiped, reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'manual' };
  }

  /**
   * Handle server-pushed `credential.revoked` notification (string `credentialId`,
   * `{ credentialId | id }` frame, or empty to evict all). Immediately evicts OAuth
   * tokens, RAM secrets, catalog cache, and wipes the offline sealed cache.
   * @param {string | { credentialId?: string, id?: string } | null} [target]
   */
  handleCredentialRevoked(target = null) {
    const rawId = typeof target === 'string'
      ? target
      : (isPlainObject(target) ? (target.credentialId ?? target.id) : '');
    const cleanId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null;
    if (cleanId) {
      this.evictOAuthToken(cleanId);
    } else {
      this.accessTokenGeneration += 1;
      this.accessTokenCache.clear();
      this.accessTokenInflight.clear();
    }
    this.wipeOfflineCache(cleanId ? `credential-revoked:${cleanId}` : 'credential-revoked');
    this.invalidateCatalogCache();
    return { ok: true, credentialId: cleanId, wiped: true };
  }

  /**
   * Clear in-memory minted token, catalog, synced API-key caches, and offline sealed cache.
   * @param {string} [reason]
   */
  clearCache(reason = 'clear-cache') {
    this.accessTokenGeneration += 1;
    this.accessTokenCache.clear();
    this.accessTokenInflight.clear();
    this.lastSessionScope = null;
    this.wipeOfflineCache(reason);
    this.invalidateCatalogCache();
  }
}

module.exports = {
  CloudBackedCredentialProvider,
};
