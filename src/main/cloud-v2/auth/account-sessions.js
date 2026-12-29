'use strict';

const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { constantTimeEqual } = require('../../../shared/secret');
const {
  TARGET_KINDS, canonicalizeOrigin, deriveCloudEndpointId, deriveCloudNodeId, computeTargetKey,
} = require('../../../shared/env-contract/target-ref');
const { deriveTrustTier, classifyBilling } = require('../security/target-policy');
const { CONNECTION_STATES, createConnectionFsm } = require('../gateway/connection-fsm');

const AUTH_TERMINAL_CODES = new Set([
  'AUTH_REQUIRED',
  'AUTH_EXPIRED',
  'AUTH_REVOKED',
  'UNAUTHORIZED',
  'INVALID_CREDENTIALS',
  'INVALID_GRANT',
  'OAUTH_REFRESH_REVOKED',
  'DEVICE_REVOKED',
  'ACCOUNT_MISMATCH',
  'TENANT_MISMATCH',
  'SPACE_ACCESS_DENIED',
  'SPACE_ID_REQUIRED',
  'PRIMARY_ORIGIN_MISMATCH',
  'FORBIDDEN',
]);

/** @param {unknown} err */
function httpStatusOf(err) {
  if (err && typeof err === 'object' && 'status' in err) {
    const raw = /** @type {{ status?: unknown }} */ (err).status;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  }
  return 0;
}

/** @param {unknown} err */
function isAuthTerminalError(err) {
  const code = errorCodeOf(err);
  if (code.startsWith('PROXY_') || code.startsWith('SSRF_')) return false;
  if (AUTH_TERMINAL_CODES.has(code)) return true;
  const status = httpStatusOf(err);
  return status === 401 || status === 403;
}

/** @param {unknown} err */
function isRetryableAuthStatus(err) {
  const code = errorCodeOf(err);
  if (code.startsWith('PROXY_') || code.startsWith('SSRF_')) return false;
  if (code === 'DEVICE_REVOKED' || code === 'OAUTH_REFRESH_REVOKED' || code === 'INVALID_GRANT') return false;
  return httpStatusOf(err) === 401 || code === 'UNAUTHORIZED' || code === 'AUTH_EXPIRED';
}

/**
 * @typedef {import('./multi-origin-store').OriginConnectionRecord} Connection
 * @typedef {import('./multi-origin-store').OriginTokenBundle} Credentials
 * @typedef {ReturnType<typeof import('../provider/wisle-cloud-provider').createWisleCloudProvider>} Provider
 * @typedef {Awaited<ReturnType<Provider['listSpaces']>>['spaces']} Spaces
 * @typedef {Awaited<ReturnType<Provider['listDevices']>>} Devices
 * @typedef {object} Session
 * @property {Connection} conn
 * @property {Provider} provider
 * @property {Spaces} spaces
 * @property {Devices} devices
 * @property {string|null} deviceError
 * @property {ReturnType<typeof describeTarget>} target
 * @property {number} generationId
 * @property {number} fsmGenId
 * @property {Promise<Credentials>|null} refreshing
 * @property {Map<string, Promise<Awaited<ReturnType<Provider['issueDataPlaneToken']>>>>} grants
 * @property {AbortController} controller
 */

/** @param {{kind:string,origin:string,allowPrivateNetwork?:boolean,allowLoopbackDev?:boolean}} conn */
function providerKey(conn) {
  if (conn.kind === TARGET_KINDS.PRIMARY_CLOUD) return 'wisle-cloud';
  // Network consent belongs to a connection. Never widen another account's policy.
  const suffix = (conn.allowPrivateNetwork ? ':private' : '') + (conn.allowLoopbackDev ? ':dev' : '');
  return `self-hosted:${conn.origin}${suffix}`;
}

/** @param {Connection} conn @param {string} primaryOrigin */
function describeTarget(conn, primaryOrigin) {
  const spaceId = conn.spaceId || 'default';
  const endpointId = deriveCloudEndpointId(spaceId);
  const kind = conn.kind;
  return {
    targetKey: computeTargetKey({ connectionId: conn.connectionId, spaceId, endpointId }),
    connectionId: conn.connectionId, spaceId, endpointId, kind, origin: conn.origin,
    partition: { origin: conn.origin, userId: conn.userId, tenantId: conn.tenantId },
    providerId: providerKey(conn),
    nodeId: deriveCloudNodeId(conn.origin, spaceId),
    trustTier: deriveTrustTier({ kind, origin: conn.origin, primaryOrigin }),
    ...classifyBilling({ kind, modelSource: kind === TARGET_KINDS.PRIMARY_CLOUD ? 'official-proxy' : 'byok' }),
    displayName: conn.displayName,
  };
}

/** @param {Spaces} spaces @param {string|null|undefined} id */
function selectMemberSpace(spaces, id) {
  if (!id && spaces.length !== 1) throw createCloudError('SPACE_ID_REQUIRED', 'Select a space for this account');
  const space = id ? spaces.find((item) => item.id === id) : spaces[0];
  if (!space?.tenantId) throw createCloudError('SPACE_ACCESS_DENIED', 'Cannot verify membership of this space');
  return space;
}

/** @param {Provider} provider @param {Credentials} credentials @param {string} [expectedUser] */
async function verifyAccount(provider, credentials, expectedUser) {
  const ctx = { accessToken: credentials.accessToken };
  const account = await provider.getAuthStatus(ctx);
  if (expectedUser && expectedUser !== account.userId) {
    throw createCloudError('ACCOUNT_MISMATCH', 'Credentials belong to another account');
  }
  const { spaces } = await provider.listSpaces(ctx);
  return { account, spaces };
}

/** @param {Connection} conn @param {string} accessToken @param {AbortSignal} [signal] */
function context(conn, accessToken, signal) {
  return {
    accessToken, connectionId: conn.connectionId, userId: conn.userId, spaceId: conn.spaceId,
    tenantId: conn.tenantId, signal,
  };
}

/**
 * Stored connections, verified accounts and active routes have distinct lifetimes.
 * Each live route owns its access rotation, data tokens, streams and device state.
 * @param {object} deps
 * @param {string} deps.primaryOrigin
 * @param {ReturnType<typeof import('./multi-origin-store').createMultiOriginStore>} deps.store
 * @param {ReturnType<typeof import('../gateway/environment-gateway').createEnvironmentGateway>} deps.gateway
 * @param {ReturnType<typeof import('../../../shared/env-client').createEnvironmentRegistry>} deps.envRegistry
 * @param {(conn: Pick<Connection,'origin'|'kind'|'allowPrivateNetwork'|'allowLoopbackDev'>) => Provider} deps.providerFor
 * @param {(id:string) => void} deps.dropProvider
 * @param {(id:string,caps: import('../../../shared/env-contract/target-ref').CapabilitySet|null) => void} deps.setCapabilities
 * @param {import('../security/ssrf-guard').DnsLookupFn} [deps.dnsLookup]
 * @param {() => number} [deps.now]
 */
function createAccountSessions(deps) {
  const { store, primaryOrigin, gateway, envRegistry } = deps;
  const now = deps.now || Date.now;
  /** @type {Map<string, Session>} */
  const active = new Map();
  /** @type {Map<string, string>} */
  const failures = new Map();
  /** @type {Map<string, ReturnType<typeof createConnectionFsm>>} */
  const fsms = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Promise<unknown>|null} */
  let starting = null;
  /** @type {Promise<unknown>|null} */
  let restoring = null;
  let restoringForce = false;
  let disposed = false;
  /** @type {string|null} */
  let selectedId = typeof store.getSelectedConnectionId === 'function' ? store.getSelectedConnectionId() : null;
  /** @type {Map<string, Promise<void>>} */
  const restoringIds = new Map();

  function notify() {
    for (const listener of listeners) listener();
  }

  /** @param {string} id @param {string} [targetKey] */
  function ensureFsm(id, targetKey) {
    let fsm = fsms.get(id);
    if (!fsm) {
      fsm = createConnectionFsm({ targetKey: targetKey || id, now });
      fsm.onTransition((ev) => {
        const sess = active.get(id);
        if (sess) {
          envRegistry.get(sess.target.targetKey)?.setState?.(ev.toState);
        }
      });
      fsms.set(id, fsm);
    }
    return fsm;
  }

  /** @param {string} id @param {import('../gateway/connection-fsm').ConnectionState} nextState @param {string} reason @param {string | null} [errorCode] */
  function setFsmState(id, nextState, reason, errorCode = null) {
    const fsm = fsms.get(id);
    if (!fsm) return;
    if (fsm.getState() === nextState) return;
    try {
      fsm.transition(nextState, { genId: fsm.getGenerationId(), reason, errorCode });
    } catch {
      // Ignore disallowed transitions during rapid reconnect/logout races.
    }
  }

  /** @param {Session} session */
  function assertCurrent(session) {
    if (disposed || active.get(session.conn.connectionId) !== session) {
      throw createCloudError('CONNECTION_CHANGED', 'The account or space changed');
    }
  }

  /** @param {string} id @param {string} [reason] @param {{ preserveFsm?: boolean }} [opts] */
  function detach(id, reason, opts = {}) {
    const existing = active.get(id);
    if (reason) failures.set(id, reason);
    else failures.delete(id);
    deps.setCapabilities(id, null);
    if (!opts.preserveFsm) {
      const fsm = fsms.get(id);
      if (fsm) {
        if (existing) fsm.teardown(existing.fsmGenId, reason || 'detach', reason || null);
        else fsm.teardown(fsm.getGenerationId(), reason || 'detach', reason || null);
      }
    }
    if (!existing) return;
    active.delete(id);
    existing.controller.abort();
    existing.grants.clear();
    const key = existing.target.targetKey;
    envRegistry.unregister(key, existing.generationId);
    gateway.unregisterTarget(key, existing.generationId);
  }

  /** @param {Session} session @param {Credentials} tokens */
  async function rotate(session, tokens) {
    if (!tokens.refreshToken) throw createCloudError('AUTH_REQUIRED', 'Sign in again to renew this account');
    const next = await session.provider.refresh(tokens.refreshToken);
    assertCurrent(session);
    if (next.user.id !== session.conn.userId) throw createCloudError('ACCOUNT_MISMATCH', 'Account changed during renewal');
    store.updateTokens(session.conn.connectionId, next);
    session.grants.clear();
    return next;
  }

  /** @param {Session} session @param {{ forceRefresh?: boolean }} [opts] */
  async function requestContext(session, opts = {}) {
    assertCurrent(session);
    const id = session.conn.connectionId;
    let tokens = store.getCredentials(id);
    if (!tokens) throw createCloudError('AUTH_REQUIRED', 'Sign in to this account');
    const needsRefresh = opts.forceRefresh === true || (tokens.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000);
    if (needsRefresh) {
      try {
        session.refreshing ??= rotate(session, tokens).finally(() => { session.refreshing = null; });
        tokens = await session.refreshing;
        const fsm = fsms.get(id);
        if (fsm && (fsm.getState() === CONNECTION_STATES.DEGRADED || fsm.getState() === CONNECTION_STATES.RECONNECTING)) {
          fsm.markConnected(session.fsmGenId, 'token_refreshed');
          failures.delete(id);
          notify();
        }
      } catch (err) {
        if (active.get(id) === session) {
          if (isAuthTerminalError(err)) {
            const code = errorCodeOf(err) || 'AUTH_REQUIRED';
            detach(id, code);
            notify();
          } else {
            const code = errorCodeOf(err) || 'NETWORK_UNAVAILABLE';
            failures.set(id, code);
            setFsmState(id, CONNECTION_STATES.DEGRADED, 'refresh_transient_failure', code);
            notify();
          }
        }
        throw err;
      }
    }
    assertCurrent(session);
    return context(session.conn, tokens.accessToken, session.controller.signal);
  }

  /**
   * Wrap a provider so authenticated calls automatically perform a single-flight
   * refresh and retry once on reactive HTTP 401/UNAUTHORIZED responses.
   * @param {Session} session
   * @returns {Provider}
   */
  function createRefreshingProvider(session) {
    const raw = session.provider;
    return new Proxy(raw, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function' || prop === 'login' || prop === 'refresh' || prop === 'logout') {
          return value;
        }
        return async (/** @type {any[]} */ ...args) => {
          const first = args[0];
          const hasCtx = Boolean(first && typeof first === 'object' && 'accessToken' in first);
          try {
            return await value.apply(target, args);
          } catch (err) {
            if (!hasCtx || !isRetryableAuthStatus(err) || disposed || active.get(session.conn.connectionId) !== session) {
              throw err;
            }
            const currentTokens = store.getCredentials(session.conn.connectionId);
            const alreadyRotated = Boolean(
              currentTokens?.accessToken
              && !constantTimeEqual(currentTokens.accessToken, String(first.accessToken || ''))
              && (currentTokens.expiresAtMs == null || currentTokens.expiresAtMs > now() + 20_000),
            );
            const refreshedCtx = await requestContext(session, { forceRefresh: !alreadyRotated });
            const nextArgs = [{ ...first, accessToken: refreshedCtx.accessToken }, ...args.slice(1)];
            return await value.apply(target, nextArgs);
          }
        };
      },
    });
  }

  /** @param {Session} session @param {string} path */
  async function dataGrant(session, path) {
    const ctx = await requestContext(session);
    const spaceId = session.target.spaceId;
    const audience = path === '/api/remote.mux' ? 'space-mux' : path.startsWith('/dsh-bots/') ? 'space-bots' : 'space-proxy';
    const endpoint = audience === 'space-mux' ? path : audience === 'space-bots' ? '/dsh-bots' : '/api';
    const previous = session.grants.get(audience);
    if (previous) {
      const cached = await previous;
      assertCurrent(session);
      if (cached.expiresAtMs > now() + 10_000) return cached;
      if (session.grants.get(audience) === previous) session.grants.delete(audience);
    }
    let pending = session.grants.get(audience);
    if (!pending) {
      pending = createRefreshingProvider(session).issueDataPlaneToken(ctx, spaceId, { audience, endpoint });
      session.grants.set(audience, pending);
    }
    try {
      const result = await pending;
      assertCurrent(session);
      if (result.aud !== audience || result.scope !== endpoint || result.spaceId !== spaceId ||
          result.tenantId !== ctx.tenantId || result.expiresAtMs <= now()) {
        throw createCloudError('TOKEN_SCOPE_MISMATCH', 'Data token does not match this route');
      }
      if (!session.grants.has(audience)) {
        session.grants.set(audience, Promise.resolve(result));
      }
      return result;
    } catch (err) {
      if (session.grants.get(audience) === pending) session.grants.delete(audience);
      throw err;
    }
  }

  /** @param {Session} session */
  async function refreshDevices(session) {
    const devices = await session.provider.listDevices(await requestContext(session));
    assertCurrent(session);
    session.devices = devices;
    session.deviceError = null;
    return devices;
  }

  /** @param {Session} session @param {string} deviceId */
  async function revokeDevice(session, deviceId) {
    const before = await refreshDevices(session);
    const device = before.find((row) => row.deviceId === deviceId || row.id === deviceId);
    if (!device) throw createCloudError('DEVICE_NOT_FOUND', 'Device does not belong to this account and space');
    const revoked = await session.provider.revokeDevice(await requestContext(session), device.deviceId);
    assertCurrent(session);
    const devices = await refreshDevices(session);
    if (revoked.deviceId !== device.deviceId || revoked.state !== 'tombstone' ||
        devices.some((row) => row.deviceId === device.deviceId)) {
      throw createCloudError('DEVICE_REVOCATION_UNCONFIRMED', 'Device removal was not confirmed');
    }
    return devices;
  }

  /** @param {Connection} conn @param {Provider} provider @param {Spaces} spaces */
  async function attach(conn, provider, spaces) {
    const id = conn.connectionId;
    detach(id);
    const target = describeTarget(conn, primaryOrigin);
    const fsm = ensureFsm(id, target.targetKey);
    const { generationId: fsmGenId } = fsm.beginSession({ reason: 'attach' });
    /** @type {Session} */
    const session = {
      conn, provider, spaces, target, generationId: 0, fsmGenId, refreshing: null,
      devices: [], deviceError: null, grants: new Map(), controller: new AbortController(),
    };
    active.set(id, session);
    try {
      const ctx = await requestContext(session);
      const [{ capabilities }] = await Promise.all([
        provider.negotiateCapabilities(ctx),
        dataGrant(session, '/api'),
        starting ??= gateway.start().finally(() => { starting = null; }),
      ]);
      assertCurrent(session);
      const route = gateway.registerTarget(target.targetKey, {
        upstreamOrigin: conn.origin, spaceId: target.spaceId, tenantId: conn.tenantId, kind: conn.kind,
        protocolVersion: capabilities.protocolVersion, dnsLookup: deps.dnsLookup,
        ssrfPolicy: { allowPrivateNetwork: conn.allowPrivateNetwork, allowLoopbackDev: conn.allowLoopbackDev },
        getUpstreamAuth: ({ url }) => dataGrant(session, new URL(url).pathname.slice(('/spaces/' + encodeURIComponent(target.spaceId)).length)),
      });
      session.generationId = route.generationId;
      fsm.markConnected(fsmGenId, 'attached');
      envRegistry.register({
        targetKey: target.targetKey, targetRef: target, capabilities, generationId: route.generationId,
        gatewayOrigin: String(gateway.getOrigin()), gatewayToken: gateway.getGatewayToken(), state: fsm.getState(),
      });
      deps.setCapabilities(id, capabilities);
      try {
        await refreshDevices(session);
      } catch (error) {
        assertCurrent(session);
        session.deviceError = errorCodeOf(error) || 'DEVICES_UNAVAILABLE';
      }
      assertCurrent(session);
      failures.delete(id);
      return conn;
    } catch (err) {
      if (active.get(id) === session) {
        const terminal = isAuthTerminalError(err);
        const code = errorCodeOf(err) || (terminal ? 'AUTH_REQUIRED' : 'CONNECTION_UNAVAILABLE');
        detach(id, code, { preserveFsm: !terminal });
        if (!terminal) {
          setFsmState(id, CONNECTION_STATES.RECONNECTING, 'attach_transient_failed', code);
        }
      }
      throw err;
    }
  }

  /** @param {Connection} record */
  function restoreOne(record) {
    const id = record.connectionId;
    const existing = restoringIds.get(id);
    if (existing) return existing;
    const operation = restoreSaved(record).finally(() => restoringIds.delete(id));
    restoringIds.set(id, operation);
    return operation;
  }

  /** @param {Provider} provider @param {Connection} record @param {() => boolean} isCurrent */
  async function loadRestoredTokens(provider, record, isCurrent) {
    let tokens = store.getCredentials(record.connectionId);
    if (!tokens) throw createCloudError('AUTH_REQUIRED', 'Saved account has no credentials');
    if (tokens.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000 && tokens.refreshToken) {
      const next = await provider.refresh(tokens.refreshToken);
      if (!isCurrent()) return null;
      if (next.user.id !== record.userId) throw createCloudError('ACCOUNT_MISMATCH', 'Refreshed account mismatch');
      store.updateTokens(record.connectionId, next);
      record.updatedAtMs = store.getConnection(record.connectionId)?.updatedAtMs ?? record.updatedAtMs;
      tokens = next;
    }
    return tokens;
  }

  /** @param {Connection} record */
  async function restoreSaved(record) {
    const id = record.connectionId;
    const target = describeTarget(record, primaryOrigin);
    const fsm = ensureFsm(id, target.targetKey);
    const current = () => !disposed && !active.has(id) && store.getConnection(id)?.updatedAtMs === record.updatedAtMs;
    try {
      fsm.beginSession({ reason: 'restore' });
      const provider = deps.providerFor(record);
      if (provider.origin !== record.origin || provider.kind !== record.kind) {
        throw createCloudError('PRIMARY_ORIGIN_MISMATCH', 'Sign in at the current cloud address');
      }
      const tokens = await loadRestoredTokens(provider, record, current);
      if (!tokens) return;
      const { spaces } = await verifyAccount(provider, tokens, record.userId);
      const space = selectMemberSpace(spaces, record.spaceId);
      if (record.tenantId && record.tenantId !== space.tenantId) {
        throw createCloudError('TENANT_MISMATCH', 'Saved tenant no longer owns this space');
      }
      if (!current()) return;
      const conn = record.spaceId && record.tenantId ? record
        : store.upsertConnection({ ...record, tenantId: space.tenantId, spaceId: space.id });
      await attach(conn, provider, spaces);
      notify();
    } catch (error) {
      if (!current()) return;
      const terminal = isAuthTerminalError(error);
      const code = errorCodeOf(error) || (terminal ? 'AUTH_REQUIRED' : 'NETWORK_UNAVAILABLE');
      failures.set(id, code);
      setFsmState(id, terminal ? CONNECTION_STATES.DISCONNECTED : CONNECTION_STATES.RECONNECTING,
        terminal ? 'restore_auth_failed' : 'restore_transient_failed', code);
      notify();
    }
  }

  /** Start restoration. Retryable transport failures clear memoization so online/reconnect can recover. */
  function restore(force = false) {
    if (restoring && (!force || restoringForce)) return restoring;
    const priorRun = restoring;
    const candidates = store.listConnections().filter((c) => {
      if (active.has(c.connectionId)) return false;
      const priorFailure = failures.get(c.connectionId);
      if (!force && priorFailure && AUTH_TERMINAL_CODES.has(priorFailure)) return false;
      return true;
    });
    if (candidates.length === 0) return priorRun ?? Promise.resolve([]);
    const ops = candidates.map(restoreOne);
    const run = (priorRun ? Promise.allSettled([priorRun, ...ops]) : Promise.allSettled(ops)).finally(() => {
      if (restoring === run) {
        restoring = null;
        restoringForce = false;
      }
    });
    restoring = run;
    restoringForce = Boolean(force || restoringForce);
    return run;
  }

  /** Retry all non-active saved connections and re-probe any degraded/reconnecting active routes. */
  async function reconnectAll() {
    for (const [id, session] of active.entries()) {
      const fsm = fsms.get(id);
      const st = fsm?.getState();
      if (st === CONNECTION_STATES.DEGRADED || st === CONNECTION_STATES.RECONNECTING || st === CONNECTION_STATES.DISCONNECTED) {
        try {
          await requestContext(session);
          fsm?.markConnected(session.fsmGenId, 'reconnect_all_recovered');
          failures.delete(id);
        } catch {
          // requestContext already recorded degraded/auth state.
        }
      }
    }
    await restore(true);
    notify();
    return store.listConnections().map(view);
  }

  /**
   * @param {{action:'login'|'addOtherCloud', origin?:string, allowPrivateNetwork?:boolean, allowLoopbackDev?:boolean,
   * usernameOrEmail?:string,password?:string,accessToken?:string,refreshToken?:string|null,expiresAtMs?:number|null,
   * userId?:string,tenantId?:string|null,spaceId?:string|null,displayName?:string}} input
   */
  function loginTarget(input) {
    const primary = input.action === 'login';
    const origin = canonicalizeOrigin(input.origin || primaryOrigin);
    if (primary !== (origin === primaryOrigin)) {
      throw createCloudError('PRIMARY_ORIGIN_MISMATCH', 'Use the configured origin for your primary account');
    }
    const config = {
      kind: primary ? TARGET_KINDS.PRIMARY_CLOUD : TARGET_KINDS.OTHER_CLOUD, origin,
      allowLoopbackDev: primary ? ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(origin).hostname) : input.allowLoopbackDev === true,
      allowPrivateNetwork: !primary && input.allowPrivateNetwork === true,
    };
    return { config, primary };
  }

  /** @param {Parameters<typeof loginTarget>[0]} input */
  async function login(input) {
    const { config, primary } = loginTarget(input);
    const { origin } = config;
    const provider = deps.providerFor(config);
    const issued = input.usernameOrEmail && input.password
      ? await provider.login(input.usernameOrEmail, input.password) : null;
    const tokens = issued || {
      accessToken: input.accessToken || '', refreshToken: input.refreshToken, expiresAtMs: input.expiresAtMs,
    };
    if (!tokens.accessToken) throw createCloudError('AUTH_REQUIRED', 'Sign in to verify this account');
    const { account, spaces } = await verifyAccount(provider, tokens, input.userId ?? issued?.user.id);
    const space = selectMemberSpace(spaces, input.spaceId ?? issued?.defaultSpace.id);
    if (input.tenantId && input.tenantId !== space.tenantId) {
      throw createCloudError('TENANT_MISMATCH', 'The selected space belongs to a different tenant');
    }
    if (disposed) throw createCloudError('CONNECTION_CHANGED', 'Connection closed');
    const conn = store.upsertConnection({
      ...config, spaceId: space.id, tenantId: space.tenantId, userId: account.userId, tokens,
      displayName: input.displayName || account.displayName || (primary ? 'Wisle Cloud' : new URL(origin).host),
    });
    const result = await attach(conn, provider, spaces);
    if (primary) {
      selectedId = conn.connectionId;
      store.setSelectedConnectionId?.(selectedId);
    }
    return result;
  }

  /** @param {Session} session @param {string} spaceId */
  async function changeSpace(session, spaceId) {
    const ctx = await requestContext(session);
    const { spaces } = await session.provider.listSpaces(ctx);
    assertCurrent(session);
    const space = selectMemberSpace(spaces, spaceId);
    const conn = store.upsertConnection({ ...session.conn, spaceId, tenantId: space.tenantId });
    return attach(conn, session.provider, spaces);
  }

  /** @param {string} id @param {string} reason */
  async function logout(id, reason) {
    const conn = store.getConnection(id);
    if (!conn) throw createCloudError('CONNECTION_NOT_FOUND', 'Unknown account');
    const provider = deps.providerFor(conn);
    const tokens = provider.origin === conn.origin && provider.kind === conn.kind ? store.getCredentials(id) : null;
    detach(id);
    fsms.get(id)?.dispose();
    fsms.delete(id);
    if (selectedId === id) {
      selectedId = null;
      store.setSelectedConnectionId?.(null);
    }
    const revoked = store.revokeConnection(id, { reason });
    if (conn.kind === TARGET_KINDS.OTHER_CLOUD && !store.listConnections().some((rec) => providerKey(rec) === providerKey(conn))) {
      deps.dropProvider(providerKey(conn));
    }
    notify();
    if (reason === 'DEVICE_REVOKED' || !tokens) return { ...revoked, serverLoggedOut: null };
    try {
      await provider.logout(context(conn, tokens.accessToken), tokens.refreshToken);
      return { ...revoked, serverLoggedOut: true };
    } catch {
      return { ...revoked, serverLoggedOut: false };
    }
  }

  function current() {
    const ready = Array.from(active.values()).filter((s) => s.generationId > 0);
    const primary = ready.filter((s) => s.conn.kind === TARGET_KINDS.PRIMARY_CLOUD);
    return primary.find((s) => s.conn.connectionId === selectedId) ||
      primary.sort((a, b) => b.conn.updatedAtMs - a.conn.updatedAtMs)[0] || ready[0] || null;
  }

  /** @param {Session} session */
  function selectAccount(session) {
    assertCurrent(session);
    if (session.conn.kind !== TARGET_KINDS.PRIMARY_CLOUD) {
      throw createCloudError('INVALID_ACCOUNT', 'Only verified primary accounts can be selected');
    }
    selectedId = session.conn.connectionId;
    store.setSelectedConnectionId?.(selectedId);
    return session.conn;
  }

  /**
   * Update live readiness state (`Connected` | `Warming` | `Sleeping` | `Degraded`) for an active session.
   * @param {string} id
   * @param {import('../gateway/connection-fsm').ConnectionState} nextState
   * @param {string} [reason]
   */
  function reportReadinessState(id, nextState, reason = 'readiness_probe') {
    const session = active.get(id);
    if (!session) return;
    const fsm = fsms.get(id);
    if (!fsm || fsm.getState() === nextState) return;
    setFsmState(id, nextState, reason);
    notify();
  }

  /**
   * Resolve a fresh authenticated `{ provider, reqCtx }` for transfer/recovery operations.
   * Always refreshes expired access tokens via `requestContext()` and wraps `provider`
   * with single-flight reactive 401 refresh retry.
   * @param {import('../transfer/wal-journal').WalTargetSummary} target
   */
  async function resolveAccessForTarget(target) {
    const conn = store.getConnection(target.connectionId) ??
      (target.userId && target.tenantId ? store.getConnectionByOrigin(target.origin, target.userId) : null);
    if (!conn || conn.origin !== target.origin || conn.kind !== target.kind || conn.spaceId !== target.spaceId ||
        (target.userId && target.userId !== conn.userId) ||
        (target.tenantId !== undefined && target.tenantId !== conn.tenantId) ||
        providerKey(conn) !== target.providerId) {
      return { provider: null, reqCtx: null };
    }
    let session = active.get(conn.connectionId);
    if (!session?.generationId) {
      await restoreOne(conn);
      session = active.get(conn.connectionId);
    }
    if (!session?.generationId) {
      return { provider: null, reqCtx: null };
    }
    try {
      const reqCtx = await requestContext(session);
      return {
        provider: createRefreshingProvider(session),
        reqCtx: { ...reqCtx, spaceId: target.spaceId || conn.spaceId },
      };
    } catch {
      return { provider: null, reqCtx: null };
    }
  }

  /** @param {string} [id] @param {string} [spaceId] @param {number} [generationId] */
  function requireSession(id, spaceId, generationId) {
    const session = id ? active.get(id) : current();
    if (!session?.generationId) throw createCloudError('AUTH_REQUIRED', 'Verify this account before use');
    if (generationId != null && generationId !== session.generationId) {
      throw createCloudError('CONNECTION_CHANGED', 'The selected connection has been replaced');
    }
    if (spaceId && spaceId !== session.conn.spaceId) throw createCloudError('SPACE_CHANGED', 'Space selection changed');
    return session;
  }

  /** @param {Connection} conn */
  function view(conn) {
    const session = active.get(conn.connectionId);
    const authenticated = Boolean(session?.generationId);
    const fsmState = fsms.get(conn.connectionId)?.getState();
    const failCode = failures.get(conn.connectionId) || null;
    const connectionState = fsmState ?? (authenticated ? CONNECTION_STATES.CONNECTED : (failCode && !AUTH_TERMINAL_CODES.has(failCode) ? CONNECTION_STATES.RECONNECTING : CONNECTION_STATES.DISCONNECTED));
    return {
      ...describeTarget(conn, primaryOrigin), spaceId: conn.spaceId,
      userId: conn.userId, tenantId: conn.tenantId, updatedAtMs: conn.updatedAtMs,
      allowPrivateNetwork: conn.allowPrivateNetwork, spaces: session?.spaces ?? [],
      authenticated, available: authenticated, generationId: session?.generationId ?? 0,
      state: connectionState,
      connectionState,
      disabledReason: authenticated ? null : failCode || (conn.spaceId ? 'AUTH_REQUIRED' : 'SPACE_NOT_SELECTED'),
    };
  }

  return {
    login, logout, changeSpace, selectAccount, restore, reconnectAll, view, assertCurrent, current,
    requireSession, requestContext, resolveAccessForTarget, reportReadinessState,
    refreshDevices, revokeDevice, detach,
    /** @param {string} id */
    reconnect: async (id) => {
      const conn = store.getConnection(id);
      if (!conn) throw createCloudError('CONNECTION_NOT_FOUND', 'Unknown account');
      detach(id);
      await restoreOne(conn);
      return requireSession(id);
    },
    /** @param {() => void} listener */
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    dispose() {
      disposed = true;
      listeners.clear();
      for (const id of active.keys()) detach(id);
      for (const fsm of fsms.values()) fsm.dispose();
      fsms.clear();
      void starting?.then(() => gateway.stop(), () => {});
    },
  };
}

module.exports = { createAccountSessions, providerKey };
