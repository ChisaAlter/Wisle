'use strict';

const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { constantTimeEqual } = require('../../../shared/secret');
const { TARGET_KINDS } = require('../../../shared/env-contract/target-ref');
const { RUNTIME_STATES } = require('../../../shared/env-contract/target-state');
const { CONNECTION_STATES, createConnectionFsm } = require('../gateway/connection-fsm');
const {
  NON_RETRYABLE_RESTORE_CODES,
  markAuthEndpointError,
  isFromAuthoritativeAuth,
  isAuthTerminalError,
  providerKey,
  describeTarget,
  selectMemberSpace,
  refreshMetaFor,
  readAuthStatus,
  verifyAccount,
  context,
  buildAccountView,
  resolveLoginTarget,
  resolveLoginDisplayName,
  restoreFsmForRuntimeState,
  tagCurrentDeviceAndMachineId,
} = require('./account-session-policy');
const { createRefreshingProviderProxy, rotateForConnection } = require('./refreshing-provider');

/** @type {Readonly<Partial<Record<import('../gateway/connection-fsm').ConnectionState, import('../../../shared/env-contract/target-state').RuntimeState>>>} */
const FSM_RUNTIME_STATE = Object.freeze({ Connected: RUNTIME_STATES.ACTIVE, Warming: RUNTIME_STATES.WARMING, Sleeping: RUNTIME_STATES.SLEEPING, Probing: RUNTIME_STATES.UNKNOWN });

/**
 * @typedef {import('./multi-origin-store').OriginConnectionRecord} Connection
 * @typedef {import('./multi-origin-store').OriginTokenBundle} Credentials
 * @typedef {ReturnType<typeof import('../provider/wisle-cloud-provider').createWisleCloudProvider>} Provider
 * @typedef {Awaited<ReturnType<Provider['listSpaces']>>['spaces']} Spaces
 * @typedef {Awaited<ReturnType<Provider['listDevices']>>} Devices
 * @typedef {import('../../../shared/env-contract/target-state').RuntimeState} RuntimeState
 * @typedef {object} Session
 * @property {Connection} conn
 * @property {Provider} provider
 * @property {Spaces} spaces
 * @property {string|null} avatarUrl
 * @property {Devices} devices
 * @property {string|null} selfMachineId
 * @property {string|null} deviceError
 * @property {ReturnType<typeof describeTarget>} target
 * @property {number} generationId
 * @property {number} fsmGenId
 * @property {RuntimeState} runtimeState
 * @property {Promise<Credentials>|null} refreshing
 * @property {Map<string, Promise<Awaited<ReturnType<Provider['issueDataPlaneToken']>>>>} grants
 * @property {AbortController} controller
 */

/**
 * Stored connections, verified accounts and active routes have distinct lifetimes.
 * Each live route owns its access rotation, data tokens, streams and device state.
 * @param {object} deps
 * @param {string} deps.primaryOrigin
 * @param {ReturnType<typeof import('./multi-origin-store').createMultiOriginStore>} deps.store
 * @param {ReturnType<typeof import('../security/keychain-vault').createKeychainVault>} [deps.vault]
 * @param {ReturnType<typeof import('../gateway/environment-gateway').createEnvironmentGateway>} deps.gateway
 * @param {ReturnType<typeof import('../../../shared/env-client').createEnvironmentRegistry>} deps.envRegistry
 * @param {(conn: Pick<Connection,'origin'|'kind'|'allowPrivateNetwork'|'allowLoopbackDev'>) => Provider} deps.providerFor
 * @param {(id:string) => void} deps.dropProvider
 * @param {(id:string,caps: import('../../../shared/env-contract/target-ref').CapabilitySet|null) => void} deps.setCapabilities
 * @param {import('../security/ssrf-guard').DnsLookupFn} [deps.dnsLookup]
 * @param {string | null} [deps.selfMachineId]
 * @param {() => number} [deps.now]
 */
function createAccountSessions(deps) {
  const { store, primaryOrigin, gateway, envRegistry } = deps;
  const now = deps.now || Date.now;
  /** @type {Map<string, Session>} */
  const active = new Map();
  /** @type {Map<string, Session>} */
  const attaching = new Map();
  /** @type {Map<string, string>} */
  const failures = new Map();
  /** @type {Set<string>} */
  const authExpiredIds = new Set();
  /** @type {Set<string>} */
  const verifiedIds = new Set();
  /** @type {Map<string, ReturnType<typeof createConnectionFsm>>} */
  const fsms = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Map<string, Promise<Credentials>>} */
  const restoreRefreshings = new Map();
  /** @type {Map<string, Promise<void>>} */
  const restoringIds = new Map();
  /** @type {Promise<unknown>|null} */
  let starting = null;
  /** @type {Promise<unknown>|null} */
  let restoring = null;
  let restoringForce = false;
  /** @type {Promise<void>|null} */
  let powerRecoveryInFlight = null;
  let disposed = false;
  /** @type {string|null} */
  let selectedId = typeof store.getSelectedConnectionId === 'function' ? store.getSelectedConnectionId() : null;

  function notify() {
    if (disposed) return;
    for (const listener of [...listeners]) { try { listener(); } catch { /* isolate subscriber errors */ } }
  }

  /** @param {string} id @param {string} [targetKey] */
  function ensureFsm(id, targetKey) {
    let fsm = fsms.get(id);
    if (!fsm) {
      fsm = createConnectionFsm({ targetKey: targetKey || id, now });
      fsm.onTransition((ev) => {
        const sess = active.get(id);
        if (sess) {
          const mapped = FSM_RUNTIME_STATE[ev.toState];
          if (mapped) sess.runtimeState = mapped;
          envRegistry.get(sess.target.targetKey)?.setState?.(ev.toState);
        }
        notify();
      });
      fsms.set(id, fsm);
    }
    return fsm;
  }

  /** @param {string} id @param {import('../gateway/connection-fsm').ConnectionState} nextState @param {string} reason @param {string | null} [errorCode] */
  function setFsmState(id, nextState, reason, errorCode = null) {
    const fsm = fsms.get(id);
    if (!fsm || fsm.getState() === nextState) return;
    try {
      fsm.transition(nextState, { genId: fsm.getGenerationId(), reason, errorCode });
    } catch (err) {
      if (errorCodeOf(err) === 'FSM_INVALID_TRANSITION') return;
      throw err;
    }
  }

  /** @param {Session} session */
  function assertCurrent(session) {
    if (disposed || active.get(session.conn.connectionId) !== session) {
      throw createCloudError('CONNECTION_CHANGED', 'The account or space changed');
    }
  }

  /** @param {Session} session */
  function assertAttachCurrent(session) {
    const id = session.conn.connectionId;
    if (disposed || (attaching.get(id) !== session && active.get(id) !== session)) {
      throw createCloudError('CONNECTION_CHANGED', 'The account or space changed');
    }
  }

  /** @param {string} id @param {string} [reason] @param {{ preserveFsm?: boolean, isAuthTerminal?: boolean }} [opts] */
  function detach(id, reason, opts = {}) {
    const existing = active.get(id);
    const pendingAttach = attaching.get(id);
    const hadState = Boolean(existing || pendingAttach);
    if (reason) {
      failures.set(id, reason);
      if (opts.isAuthTerminal) {
        authExpiredIds.add(id);
        verifiedIds.delete(id);
      }
    } else {
      failures.delete(id);
      authExpiredIds.delete(id);
    }
    deps.setCapabilities(id, null);
    if (pendingAttach) {
      attaching.delete(id);
      pendingAttach.controller.abort();
      pendingAttach.grants.clear();
    }
    if (!opts.preserveFsm) {
      const fsm = fsms.get(id);
      if (fsm) {
        const genId = existing?.fsmGenId ?? pendingAttach?.fsmGenId ?? fsm.getGenerationId();
        fsm.teardown(genId, reason || 'detach', reason || null);
      }
    }
    if (existing) {
      active.delete(id);
      existing.controller.abort();
      existing.grants.clear();
      const key = existing.target.targetKey;
      envRegistry.unregister(key, existing.generationId);
      gateway.unregisterTarget(key, existing.generationId);
    }
    if (hadState || reason) notify();
  }

  /** @param {string} id @param {Session} session @param {string} reason */
  function restoreFsmForRuntime(id, session, reason) {
    restoreFsmForRuntimeState(fsms.get(id), session, reason, (nextState, why) => setFsmState(id, nextState, why));
  }

  /** @param {Session} session @param {{ forceRefresh?: boolean, allowAttaching?: boolean }} [opts] */
  async function requestContext(session, opts = {}) {
    if (opts.allowAttaching) assertAttachCurrent(session);
    else assertCurrent(session);
    const id = session.conn.connectionId;
    let tokens = store.getCredentials(id);
    if (!tokens) throw markAuthEndpointError(createCloudError('AUTH_REQUIRED', 'Sign in to this account'));
    const needsRefresh = opts.forceRefresh === true || (tokens.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000);
    if (needsRefresh) {
      try {
        session.refreshing ??= rotateForConnection({
          provider: session.provider, conn: session.conn, tokens, store, signal: session.controller.signal,
          guard: () => assertAttachCurrent(session),
        }).then((next) => { session.grants.clear(); return next; }).finally(() => { session.refreshing = null; });
        tokens = await session.refreshing;
        const fsm = fsms.get(id);
        if (fsm && active.get(id) === session &&
            (fsm.getState() === CONNECTION_STATES.DEGRADED || fsm.getState() === CONNECTION_STATES.RECONNECTING)) {
          restoreFsmForRuntime(id, session, 'token_refreshed');
          failures.delete(id);
          notify();
        }
      } catch (err) {
        if (active.get(id) === session) {
          if (isAuthTerminalError(err, { fromAuthoritativeAuth: isFromAuthoritativeAuth(err) })) {
            detach(id, errorCodeOf(err) || 'AUTH_REQUIRED', { isAuthTerminal: true });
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
    if (opts.allowAttaching) assertAttachCurrent(session);
    else assertCurrent(session);
    return context(session.conn, tokens.accessToken, session.controller.signal);
  }

  /** @param {Session} session @param {{ allowAttaching?: boolean }} [opts] */
  function createRefreshingProvider(session, opts = {}) {
    return createRefreshingProviderProxy({
      provider: session.provider,
      connectionId: session.conn.connectionId,
      store,
      now,
      isStillCurrent: () => !disposed && (
        opts.allowAttaching
          ? (attaching.get(session.conn.connectionId) === session || active.get(session.conn.connectionId) === session)
          : active.get(session.conn.connectionId) === session
      ),
      getRefreshedAccessToken: async ({ alreadyRotated }) => {
        const refreshedCtx = await requestContext(session, {
          forceRefresh: !alreadyRotated,
          allowAttaching: opts.allowAttaching,
        });
        return refreshedCtx.accessToken;
      },
    });
  }

  /**
   * Single-flight refresh helper for pre-attach restore operations.
   * @param {Provider} provider @param {Connection} record @param {Credentials} tokens
   * @param {() => boolean} isCurrent @param {(ts: number) => void} onUpdated @param {AbortSignal} [signal]
   */
  async function refreshRestoringTokens(provider, record, tokens, isCurrent, onUpdated, signal) {
    const id = record.connectionId;
    let pending = restoreRefreshings.get(id);
    if (!pending) {
      pending = rotateForConnection({
        provider, conn: record, tokens, store, signal,
        guard: () => { if (!isCurrent()) throw createCloudError('CONNECTION_CHANGED', 'The account or space changed'); },
      }).finally(() => restoreRefreshings.delete(id));
      restoreRefreshings.set(id, pending);
    }
    const next = await pending;
    const refreshedUpdated = store.getConnection(id)?.updatedAtMs;
    if (typeof refreshedUpdated === 'number') onUpdated(refreshedUpdated);
    return next;
  }

  /** @param {Provider} provider @param {Connection} record @param {() => boolean} isCurrent @param {(ts: number) => void} onUpdated */
  function createRestoreRefreshingProvider(provider, record, isCurrent, onUpdated) {
    return createRefreshingProviderProxy({
      provider,
      connectionId: record.connectionId,
      store,
      now,
      isStillCurrent: isCurrent,
      getRefreshedAccessToken: async ({ alreadyRotated, signal }) => {
        const currentTokens = store.getCredentials(record.connectionId);
        if (!currentTokens) throw markAuthEndpointError(createCloudError('AUTH_REQUIRED', 'Saved account has no credentials'));
        if (alreadyRotated) return currentTokens.accessToken;
        return (await refreshRestoringTokens(provider, record, currentTokens, isCurrent, onUpdated, signal)).accessToken;
      },
    });
  }

  /** @param {string} path */
  const audienceForPath = (path) => (path === '/api/remote.mux' ? 'space-mux' : path.startsWith('/dsh-bots/') ? 'space-bots' : 'space-proxy');

  /** @param {Session} session @param {string} audience @param {string | null | undefined} rejectedToken */
  function evictMatchingGrant(session, audience, rejectedToken) {
    const prev = session.grants.get(audience);
    if (!prev) return;
    if (!rejectedToken) { session.grants.delete(audience); return; }
    void prev.then((g) => { if (session.grants.get(audience) === prev && constantTimeEqual(g.token, rejectedToken)) session.grants.delete(audience); }, () => {});
  }

  /** @param {Session} session @param {string} path @param {{ allowAttaching?: boolean, forceRefresh?: boolean, rejectedToken?: string | null }} [opts] */
  async function dataGrant(session, path, opts = {}) {
    const ctx = await requestContext(session, { allowAttaching: opts.allowAttaching });
    const checkCurrent = opts.allowAttaching ? assertAttachCurrent : assertCurrent;
    const spaceId = session.target.spaceId;
    const audience = audienceForPath(path);
    const endpoint = audience === 'space-mux' ? path : audience === 'space-bots' ? '/dsh-bots' : '/api';
    const previous = session.grants.get(audience);
    if (previous) {
      const cached = await previous;
      checkCurrent(session);
      const staleByReject = opts.forceRefresh && (!opts.rejectedToken || constantTimeEqual(cached.token, opts.rejectedToken));
      if (!staleByReject && cached.expiresAtMs > now() + 10_000) return cached;
      if (session.grants.get(audience) === previous) session.grants.delete(audience);
    }
    let pending = session.grants.get(audience);
    if (!pending) {
      pending = createRefreshingProvider(session, { allowAttaching: opts.allowAttaching })
        .issueDataPlaneToken(ctx, spaceId, { audience, endpoint });
      session.grants.set(audience, pending);
    }
    try {
      const result = await pending;
      checkCurrent(session);
      if (result.aud !== audience || result.scope !== endpoint || result.spaceId !== spaceId ||
          result.tenantId !== ctx.tenantId || result.expiresAtMs <= now()) {
        throw createCloudError('TOKEN_SCOPE_MISMATCH', 'Data token does not match this route');
      }
      if (!session.grants.has(audience)) session.grants.set(audience, Promise.resolve(result));
      return result;
    } catch (err) {
      if (session.grants.get(audience) === pending) session.grants.delete(audience);
      throw err;
    }
  }

  /** @param {Session} session */
  async function refreshDevices(session) {
    const raw = await createRefreshingProvider(session).listDevices(await requestContext(session));
    assertCurrent(session);
    const { devices, selfMachineId } = tagCurrentDeviceAndMachineId(raw, deps.vault, session.conn, deps.selfMachineId);
    session.devices = devices; session.selfMachineId = selfMachineId ?? deps.selfMachineId ?? null; session.deviceError = null;
    return devices;
  }

  /** @param {Session} session @param {string} deviceId */
  async function revokeDevice(session, deviceId) {
    const before = await refreshDevices(session);
    const device = before.find((row) => row.deviceId === deviceId || row.id === deviceId);
    if (!device) throw createCloudError('DEVICE_NOT_FOUND', 'Device does not belong to this account and space');
    const revoked = await createRefreshingProvider(session).revokeDevice(await requestContext(session), device.deviceId);
    assertCurrent(session);
    const devices = await refreshDevices(session);
    if (revoked.deviceId !== device.deviceId || revoked.state !== 'tombstone' ||
        devices.some((row) => row.deviceId === device.deviceId)) {
      throw createCloudError('DEVICE_REVOCATION_UNCONFIRMED', 'Device removal was not confirmed');
    }
    return devices;
  }

  /**
   * Attach a verified connection to the local gateway and `EnvironmentRegistry`.
   * Never inserts a `generationId: 0` session into `active` before `gateway.registerTarget()`
   * finishes, and keeps `runtimeState: 'unknown'` until probed (zero-wake).
   * @param {Connection} conn @param {Provider} provider @param {Spaces} spaces
   * @param {{ fsmGenId?: number, managedByRestore?: boolean, avatarUrl?: string|null }} [opts]
   */
  async function attach(conn, provider, spaces, opts = {}) {
    const id = conn.connectionId;
    if (active.has(id) || attaching.has(id) || !opts.managedByRestore) {
      detach(id, undefined, { preserveFsm: opts.managedByRestore === true });
    }
    const target = describeTarget(conn, primaryOrigin);
    const fsm = ensureFsm(id, target.targetKey);
    const fsmGenId = opts.fsmGenId != null && fsm.isCurrentGeneration(opts.fsmGenId) && fsm.getState() === CONNECTION_STATES.PROBING
      ? opts.fsmGenId
      : fsm.beginSession({ reason: 'attach' }).generationId;
    /** @type {Session} */
    const session = {
      avatarUrl: opts.avatarUrl ?? null,
      conn, provider, spaces, target, generationId: 0, fsmGenId, runtimeState: RUNTIME_STATES.UNKNOWN,
      refreshing: null, devices: [], selfMachineId: deps.selfMachineId ?? null, deviceError: null, grants: new Map(), controller: new AbortController(),
    };
    attaching.set(id, session);
    try {
      const ctx = await requestContext(session, { allowAttaching: true });
      const refreshingProvider = createRefreshingProvider(session, { allowAttaching: true });
      const [{ capabilities }] = await Promise.all([
        refreshingProvider.negotiateCapabilities(ctx),
        dataGrant(session, '/api', { allowAttaching: true }),
        starting ??= gateway.start().finally(() => { starting = null; }),
      ]);
      assertAttachCurrent(session);
      const routePath = (/** @type {string} */ url) => new URL(url).pathname.slice(('/spaces/' + encodeURIComponent(target.spaceId)).length);
      const route = gateway.registerTarget(target.targetKey, {
        upstreamOrigin: conn.origin, spaceId: target.spaceId, tenantId: conn.tenantId, kind: conn.kind,
        protocolVersion: capabilities.protocolVersion, dnsLookup: deps.dnsLookup,
        ssrfPolicy: { allowPrivateNetwork: conn.allowPrivateNetwork, allowLoopbackDev: conn.allowLoopbackDev },
        getUpstreamAuth: ({ url, forceRefresh, rejectedToken }) => dataGrant(session, routePath(url), { forceRefresh, rejectedToken }),
        onAuthRejected: ({ url, rejectedToken }) => { if (active.get(id) === session) evictMatchingGrant(session, audienceForPath(routePath(url)), rejectedToken); },
        onRuntimeState: ({ generationId, connectionState, reasonCode }) => {
          if (active.get(id) === session && session.generationId === generationId) reportReadinessState(id, connectionState, reasonCode);
        },
      });
      session.generationId = route.generationId;
      attaching.delete(id);
      active.set(id, session);
      verifiedIds.add(id);
      authExpiredIds.delete(id);
      failures.delete(id);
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
      notify();
      return conn;
    } catch (err) {
      if (attaching.get(id) === session || active.get(id) === session) {
        const terminal = isAuthTerminalError(err, { fromAuthoritativeAuth: isFromAuthoritativeAuth(err) });
        const code = errorCodeOf(err) || (terminal ? 'AUTH_REQUIRED' : 'CONNECTION_UNAVAILABLE');
        detach(id, code, { preserveFsm: !terminal, isAuthTerminal: terminal });
        if (!terminal && !opts.managedByRestore) {
          setFsmState(id, CONNECTION_STATES.RECONNECTING, 'attach_transient_failed', code);
          notify();
        }
      }
      throw err;
    }
  }

  /** @param {Connection} record @param {{ fsmGenId?: number }} [opts] */
  function restoreOne(record, opts = {}) {
    const id = record.connectionId;
    const existing = restoringIds.get(id);
    if (existing) return existing;
    const operation = restoreSaved(record, opts).finally(() => restoringIds.delete(id));
    restoringIds.set(id, operation);
    return operation;
  }

  /** @param {string} id @param {ReturnType<typeof createConnectionFsm>} fsm @param {number} fsmGenId @param {unknown} error */
  function handleRestoreError(id, fsm, fsmGenId, error) {
    const code = errorCodeOf(error) || 'NETWORK_UNAVAILABLE';
    const terminal = isAuthTerminalError(error, { fromAuthoritativeAuth: isFromAuthoritativeAuth(error) });
    failures.set(id, code);
    if (terminal) {
      authExpiredIds.add(id);
      verifiedIds.delete(id);
      setFsmState(id, CONNECTION_STATES.DISCONNECTED, 'restore_auth_failed', code);
    } else if (NON_RETRYABLE_RESTORE_CODES.has(code)) {
      setFsmState(id, CONNECTION_STATES.DEGRADED, 'restore_non_retryable_failed', code);
    } else if (fsm.getState() === CONNECTION_STATES.PROBING) {
      fsm.scheduleReconnect(fsmGenId, (nextGenId) => {
        if (disposed || active.has(id)) return;
        const latest = store.getConnection(id);
        if (latest) void restoreOne(latest, { fsmGenId: nextGenId });
      }, { reason: 'restore_transient_failed', errorCode: code });
    } else {
      setFsmState(id, CONNECTION_STATES.RECONNECTING, 'restore_transient_failed', code);
    }
    notify();
  }

  /** @param {Connection} record @param {{ fsmGenId?: number }} [opts] */
  async function restoreSaved(record, opts = {}) {
    const id = record.connectionId;
    const fsm = ensureFsm(id, describeTarget(record, primaryOrigin).targetKey);
    let expectedUpdatedAtMs = record.updatedAtMs;
    const current = () => !disposed && !active.has(id) && store.getConnection(id)?.updatedAtMs === expectedUpdatedAtMs;
    const onUpdated = (/** @type {number} */ ts) => { expectedUpdatedAtMs = ts; };
    let fsmGenId = fsm.getGenerationId();
    try {
      const reuseProbe = opts.fsmGenId != null && fsm.isCurrentGeneration(opts.fsmGenId) && fsm.getState() === CONNECTION_STATES.PROBING;
      fsmGenId = reuseProbe ? /** @type {number} */ (opts.fsmGenId) : fsm.beginSession({ reason: 'restore' }).generationId;
      const provider = deps.providerFor(record);
      if (provider.origin !== record.origin || provider.kind !== record.kind) {
        throw createCloudError('PRIMARY_ORIGIN_MISMATCH', 'Sign in at the current cloud address');
      }
      let tokens = store.getCredentials(id);
      if (!tokens) throw markAuthEndpointError(createCloudError('AUTH_REQUIRED', 'Saved account has no credentials'));
      if (tokens.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000 && tokens.refreshToken) {
        tokens = await refreshRestoringTokens(provider, record, tokens, current, onUpdated);
        if (!current()) return;
      }
      const refreshingProvider = createRestoreRefreshingProvider(provider, record, current, onUpdated);
      const { account, spaces } = await verifyAccount(refreshingProvider, tokens, record.userId, refreshMetaFor(record));
      verifiedIds.add(id);
      const space = selectMemberSpace(spaces, record.spaceId);
      if (record.tenantId && record.tenantId !== space.tenantId) {
        throw createCloudError('TENANT_MISMATCH', 'Saved tenant no longer owns this space');
      }
      if (!current()) return;
      const conn = record.spaceId && record.tenantId ? record
        : store.upsertConnection({ ...record, tenantId: space.tenantId, spaceId: space.id });
      onUpdated(conn.updatedAtMs);
      await attach(conn, provider, spaces, { fsmGenId, managedByRestore: true, avatarUrl: account.avatarUrl });
      notify();
    } catch (error) {
      if (current()) handleRestoreError(id, fsm, fsmGenId, error);
    }
  }

  /**
   * - `restore()` / `restore(false)` / `restore(true)` restores all eligible saved accounts.
   * - `restore(connectionId, force?)` performs per-`connectionId` single-flight recovery.
   * @param {boolean | string} [forceOrId] @param {boolean} [forceFlag]
   */
  function restore(forceOrId = false, forceFlag = false) {
    if (typeof forceOrId === 'string') {
      const conn = store.getConnection(forceOrId);
      if (!conn || active.has(forceOrId)) return Promise.resolve();
      const priorFailure = failures.get(forceOrId);
      if (!forceFlag && priorFailure && NON_RETRYABLE_RESTORE_CODES.has(priorFailure)) return Promise.resolve();
      return restoreOne(conn);
    }
    const force = forceOrId === true;
    if (restoring && (!force || restoringForce)) return restoring;
    const priorRun = restoring;
    const candidates = store.listConnections().filter((c) => {
      if (active.has(c.connectionId)) return false;
      const priorFailure = failures.get(c.connectionId);
      return force || !priorFailure || !NON_RETRYABLE_RESTORE_CODES.has(priorFailure);
    });
    if (candidates.length === 0) return priorRun ?? Promise.resolve([]);
    const ops = candidates.map((c) => restoreOne(c));
    const run = (priorRun ? Promise.allSettled([priorRun, ...ops]) : Promise.allSettled(ops)).finally(() => {
      if (restoring === run) { restoring = null; restoringForce = false; }
    });
    restoring = run;
    restoringForce = Boolean(force || restoringForce);
    return run;
  }

  /** @param {string} id @param {Session} session @param {string} reason @param {{ fsmGenId?: number }} [opts] */
  async function probeAndRecoverActiveSession(id, session, reason, opts = {}) {
    const fsm = fsms.get(id);
    session.grants.clear();
    envRegistry.get(session.target.targetKey)?.rpc?.resetStreams?.();
    const reuseProbe = Boolean(
      fsm && opts.fsmGenId != null && fsm.isCurrentGeneration(opts.fsmGenId) && fsm.getState() === CONNECTION_STATES.PROBING,
    );
    const probeGenId = reuseProbe
      ? /** @type {number} */ (opts.fsmGenId)
      : (fsm ? fsm.beginSession({ reason: `${reason}_probe`, resetAttempts: false }).generationId : session.fsmGenId);
    session.fsmGenId = probeGenId;
    try {
      const ctx = await requestContext(session);
      const account = await readAuthStatus(createRefreshingProvider(session), ctx);
      assertCurrent(session);
      if (account.userId !== session.conn.userId) {
        throw createCloudError('ACCOUNT_MISMATCH', 'Credentials belong to another account');
      }
      session.avatarUrl = account.avatarUrl ?? null;
      verifiedIds.add(id);
      authExpiredIds.delete(id);
      failures.delete(id);
      restoreFsmForRuntime(id, session, `${reason}_recovered`);
    } catch (err) {
      if (active.get(id) !== session || (fsm && !fsm.isCurrentGeneration(probeGenId))) return;
      const code = errorCodeOf(err) || 'NETWORK_UNAVAILABLE';
      if (isAuthTerminalError(err, { fromAuthoritativeAuth: isFromAuthoritativeAuth(err) })) {
        detach(id, code, { isAuthTerminal: true });
      } else {
        failures.set(id, code);
        if (fsm && fsm.getState() === CONNECTION_STATES.PROBING) {
          fsm.scheduleReconnect(probeGenId, (nextGenId) => {
            if (disposed || active.get(id) !== session) return;
            void probeAndRecoverActiveSession(id, session, 'scheduled_reconnect', { fsmGenId: nextGenId });
          }, { reason: `${reason}_failed`, errorCode: code });
        } else {
          setFsmState(id, CONNECTION_STATES.RECONNECTING, `${reason}_failed`, code);
        }
      }
    }
  }

  /** Retry all non-active saved connections and re-probe any degraded/reconnecting active routes. */
  async function reconnectAll() {
    for (const [id, session] of [...active.entries()]) {
      const st = fsms.get(id)?.getState();
      if (st === CONNECTION_STATES.DEGRADED || st === CONNECTION_STATES.RECONNECTING || st === CONNECTION_STATES.DISCONNECTED) {
        await probeAndRecoverActiveSession(id, session, 'reconnect_all');
      }
    }
    await restore(true);
    notify();
    return store.listConnections().map(view);
  }

  /**
   * Passive OS wake / screen-unlock recovery hook (zero sandbox wake).
   * Only recycles grants/streams on full system `resume`, or when a session is
   * already degraded/reconnecting or its access token is expiring.
   * @param {string} [reason]
   */
  function notifyPowerRecovery(reason = 'resume') {
    if (disposed) return Promise.resolve();
    if (powerRecoveryInFlight) return powerRecoveryInFlight;
    const forceRecycle = reason !== 'unlock-screen';
    const op = (async () => {
      for (const [id, session] of [...active.entries()]) {
        const tokens = store.getCredentials(id);
        const tokenExpiring = Boolean(tokens?.expiresAtMs != null && tokens.expiresAtMs <= now() + 20_000);
        const st = fsms.get(id)?.getState();
        const unhealthy = st === CONNECTION_STATES.DEGRADED || st === CONNECTION_STATES.RECONNECTING || st === CONNECTION_STATES.DISCONNECTED;
        if (forceRecycle) {
          session.grants.clear();
          envRegistry.get(session.target.targetKey)?.rpc?.resetStreams?.();
        }
        if (tokenExpiring || unhealthy) {
          await probeAndRecoverActiveSession(id, session, 'power_recovery');
        }
      }
      await restore(false);
      notify();
    })().finally(() => {
      if (powerRecoveryInFlight === op) powerRecoveryInFlight = null;
    });
    powerRecoveryInFlight = op;
    return op;
  }

  /** @param {Parameters<typeof resolveLoginTarget>[0]} input */
  async function login(input) {
    const { config, primary, origin } = resolveLoginTarget(input, primaryOrigin);
    const provider = deps.providerFor(config);
    const issued = input.usernameOrEmail && input.password ? await provider.login(input.usernameOrEmail, input.password) : null;
    const tokens = issued || { accessToken: input.accessToken || '', refreshToken: input.refreshToken, expiresAtMs: input.expiresAtMs };
    if (!tokens.accessToken) throw createCloudError('AUTH_REQUIRED', 'Sign in to verify this account');
    const { account, spaces } = await verifyAccount(provider, tokens, input.userId ?? issued?.user.id);
    const space = selectMemberSpace(spaces, input.spaceId ?? issued?.defaultSpace.id);
    if (input.tenantId && input.tenantId !== space.tenantId) {
      throw createCloudError('TENANT_MISMATCH', 'The selected space belongs to a different tenant');
    }
    if (disposed) throw createCloudError('CONNECTION_CHANGED', 'Connection closed');
    const conn = store.upsertConnection({
      ...config, spaceId: space.id, tenantId: space.tenantId, userId: account.userId, tokens,
      displayName: resolveLoginDisplayName(input, account, primary, origin),
    });
    const result = await attach(conn, provider, spaces, { avatarUrl: account.avatarUrl });
    if (primary) { selectedId = conn.connectionId; store.setSelectedConnectionId?.(selectedId); }
    return result;
  }

  /** @param {Session} session @param {string} spaceId */
  async function changeSpace(session, spaceId) {
    const { spaces } = await createRefreshingProvider(session).listSpaces(await requestContext(session));
    assertCurrent(session);
    const space = selectMemberSpace(spaces, spaceId);
    return attach(store.upsertConnection({ ...session.conn, spaceId, tenantId: space.tenantId }), session.provider, spaces, { avatarUrl: session.avatarUrl });
  }

  /** @param {string} id @param {string} reason */
  async function logout(id, reason) {
    const conn = store.getConnection(id);
    if (!conn) throw createCloudError('CONNECTION_NOT_FOUND', 'Unknown account');
    const provider = deps.providerFor(conn);
    const tokens = provider.origin === conn.origin && provider.kind === conn.kind ? store.getCredentials(id) : null;
    detach(id);
    authExpiredIds.delete(id);
    verifiedIds.delete(id);
    fsms.get(id)?.dispose();
    fsms.delete(id);
    if (selectedId === id) { selectedId = null; store.setSelectedConnectionId?.(null); }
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
    if (session.conn.kind !== TARGET_KINDS.PRIMARY_CLOUD) throw createCloudError('INVALID_ACCOUNT', 'Only verified primary accounts can be selected');
    selectedId = session.conn.connectionId;
    store.setSelectedConnectionId?.(selectedId);
    return session.conn;
  }

  /** @param {string} id @param {import('../gateway/connection-fsm').ConnectionState} nextState @param {string} [reason] */
  function reportReadinessState(id, nextState, reason = 'readiness_probe') {
    const session = active.get(id);
    if (!session) return;
    const prevRuntime = session.runtimeState;
    const mapped = FSM_RUNTIME_STATE[nextState];
    if (mapped) session.runtimeState = mapped;
    const fsm = fsms.get(id);
    if (fsm && fsm.getState() !== nextState) setFsmState(id, nextState, reason);
    else if (session.runtimeState !== prevRuntime) notify();
  }

  /** @param {import('../transfer/wal-journal').WalTargetSummary} target */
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
    if (!session?.generationId) return { provider: null, reqCtx: null };
    try {
      const reqCtx = await requestContext(session);
      return { provider: createRefreshingProvider(session), reqCtx: { ...reqCtx, spaceId: target.spaceId || conn.spaceId } };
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
    const id = conn.connectionId;
    return buildAccountView({
      conn,
      primaryOrigin,
      session: active.get(id),
      fsmState: fsms.get(id)?.getState(),
      failCode: failures.get(id) || null,
      isAuthExpired: authExpiredIds.has(id),
      isVerified: verifiedIds.has(id),
    });
  }

  return {
    login, logout, changeSpace, selectAccount, restore, reconnectAll, notifyPowerRecovery, view, assertCurrent, current,
    requireSession, requestContext, getRefreshingProvider: createRefreshingProvider, resolveAccessForTarget, reportReadinessState,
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
      for (const id of [...attaching.keys()]) detach(id);
      for (const id of [...active.keys()]) detach(id);
      for (const fsm of fsms.values()) fsm.dispose();
      fsms.clear();
      void starting?.then(() => gateway.stop(), () => {});
    },
  };
}

module.exports = { createAccountSessions, providerKey, isAuthTerminalError };
