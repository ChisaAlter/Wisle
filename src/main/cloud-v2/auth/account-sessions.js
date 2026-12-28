'use strict';

const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const {
  TARGET_KINDS, canonicalizeOrigin, deriveCloudEndpointId, deriveCloudNodeId, computeTargetKey,
} = require('../../../shared/env-contract/target-ref');
const { deriveTrustTier, classifyBilling } = require('../security/target-policy');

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
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Promise<unknown>|null} */
  let starting = null;
  /** @type {Promise<unknown>|null} */
  let restoring = null;
  let disposed = false;
  /** @type {string|null} */
  let selectedId = null;
  /** @type {Map<string, Promise<void>>} */
  const restoringIds = new Map();

  function notify() {
    for (const listener of listeners) listener();
  }

  /** @param {Session} session */
  function assertCurrent(session) {
    if (disposed || active.get(session.conn.connectionId) !== session) {
      throw createCloudError('CONNECTION_CHANGED', 'The account or space changed');
    }
  }

  /** @param {string} id @param {string} [reason] */
  function detach(id, reason) {
    const existing = active.get(id);
    if (reason) failures.set(id, reason);
    else failures.delete(id);
    deps.setCapabilities(id, null);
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

  /** @param {Session} session */
  async function requestContext(session) {
    assertCurrent(session);
    const id = session.conn.connectionId;
    let tokens = store.getCredentials(id);
    if (!tokens) throw createCloudError('AUTH_REQUIRED', 'Sign in to this account');
    if (tokens.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000) {
      try {
        session.refreshing ??= rotate(session, tokens).finally(() => { session.refreshing = null; });
        tokens = await session.refreshing;
      } catch (err) {
        if (active.get(id) === session && ((tokens.expiresAtMs ?? 0) <= now() || errorCodeOf(err) === 'AUTH_REQUIRED')) {
          detach(id, 'AUTH_REQUIRED');
          notify();
        }
        throw err;
      }
    }
    assertCurrent(session);
    return context(session.conn, tokens.accessToken, session.controller.signal);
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
      pending = session.provider.issueDataPlaneToken(ctx, spaceId, { audience, endpoint });
      session.grants.set(audience, pending);
    }
    try {
      const result = await pending;
      assertCurrent(session);
      if (result.aud !== audience || result.scope !== endpoint || result.spaceId !== spaceId ||
          result.tenantId !== ctx.tenantId || result.expiresAtMs <= now()) {
        throw createCloudError('TOKEN_SCOPE_MISMATCH', 'Data token does not match this route');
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
    /** @type {Session} */
    const session = {
      conn, provider, spaces, target, generationId: 0, refreshing: null,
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
      envRegistry.register({
        targetKey: target.targetKey, targetRef: target, capabilities, generationId: route.generationId,
        gatewayOrigin: String(gateway.getOrigin()), gatewayToken: gateway.getGatewayToken(), state: 'Connected',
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
      if (active.get(id) === session) detach(id, errorCodeOf(err) || 'CONNECTION_UNAVAILABLE');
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

  /** @param {Connection} record */
  async function restoreSaved(record) {
    const id = record.connectionId;
    const current = () => !disposed && !active.has(id) && store.getConnection(id)?.updatedAtMs === record.updatedAtMs;
    try {
      const provider = deps.providerFor(record);
      // The primary provider has a stable registry key even when its origin changes.
      if (provider.origin !== record.origin || provider.kind !== record.kind) {
        throw createCloudError('PRIMARY_ORIGIN_MISMATCH', 'Sign in at the current cloud address');
      }
      let tokens = store.getCredentials(id);
      if (!tokens) throw createCloudError('AUTH_REQUIRED', 'Saved account has no credentials');
      if (tokens.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000 && tokens.refreshToken) {
        const next = await provider.refresh(tokens.refreshToken);
        if (!current()) return;
        if (next.user.id !== record.userId) throw createCloudError('ACCOUNT_MISMATCH', 'Refreshed account mismatch');
        store.updateTokens(id, next);
        record.updatedAtMs = store.getConnection(id)?.updatedAtMs ?? record.updatedAtMs;
        tokens = next;
      }
      const { spaces } = await verifyAccount(provider, tokens, record.userId);
      const space = selectMemberSpace(spaces, record.spaceId);
      if (record.tenantId && record.tenantId !== space.tenantId) {
        throw createCloudError('TENANT_MISMATCH', 'Saved tenant no longer owns this space');
      }
      if (!current()) return;
      const conn = record.spaceId && record.tenantId ? record
        : store.upsertConnection({ ...record, tenantId: space.tenantId, spaceId: space.id });
      await attach(conn, provider, spaces);
    } catch (error) {
      if (current()) failures.set(id, errorCodeOf(error) || 'AUTH_REQUIRED');
    }
  }

  /** Start once. Suspended or invalid accounts never block the local daemon. */
  function restore() {
    restoring ??= Promise.allSettled(store.listConnections().filter((c) => !active.has(c.connectionId)).map(restoreOne));
    return restoring;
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
    if (primary) selectedId = conn.connectionId;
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
    if (selectedId === id) selectedId = null;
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
    return session.conn;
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
    return {
      ...describeTarget(conn, primaryOrigin), spaceId: conn.spaceId,
      userId: conn.userId, tenantId: conn.tenantId, updatedAtMs: conn.updatedAtMs,
      allowPrivateNetwork: conn.allowPrivateNetwork, spaces: session?.spaces ?? [],
      authenticated, available: authenticated, generationId: session?.generationId ?? 0,
      disabledReason: authenticated ? null : failures.get(conn.connectionId) || (conn.spaceId ? 'AUTH_REQUIRED' : 'SPACE_NOT_SELECTED'),
    };
  }

  return {
    login, logout, changeSpace, selectAccount, restore, view, assertCurrent, current, requireSession, requestContext,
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
      void starting?.then(() => gateway.stop(), () => {});
    },
  };
}

module.exports = { createAccountSessions, providerKey };
