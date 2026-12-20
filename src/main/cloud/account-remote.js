'use strict';

const { createPublicKey, publicEncrypt, randomBytes } = require('node:crypto');
const { passSecretToChild } = require('../../shared/secret');
const { createCloudError } = require('./crypto-envelope');
const { ACCOUNT_REMOTE_TTL, ACCOUNT_REMOTE_OPEN_TIMEOUT } = require('../account-remote-leases');
const { openAccountWindow } = require('../account-remote-window');
const { readDefaults, relayUseTls } = require('../dshd-remote-helpers');

const PLATFORM_NAMES = new Map([['darwin', 'macOS'], ['win32', 'Windows'], ['linux', 'Linux']]);
// Allow new opens after timed-out/closed modals without letting an away host accumulate unbounded queued dialogs.
const MAX_UNSETTLED_CONFIRMS = 4;

/** @param {Record<string, any>} config */
function usesSecureRelay(config) {
  const endpoint = String(config.remoteRelayEndpoint || config.remoteRelayUrl || readDefaults().relayEndpoint || '').trim();
  return relayUseTls(config, endpoint);
}

/** @param {any} state */
function accountKey(state) {
  return state?.signedIn && state.user?.id && state.serverOrigin
    ? JSON.stringify([state.serverOrigin, state.user.id]) : '';
}

/** @param {unknown} rawLeaseIds */
function collectRevokedLeaseSet(rawLeaseIds) {
  /** @type {Set<string>} */
  const leaseSet = new Set();
  if (!Array.isArray(rawLeaseIds)) return leaseSet;
  for (const rawId of rawLeaseIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const clean = rawId.trim();
    leaseSet.add(clean);
    leaseSet.add(clean.startsWith('account_') ? clean : 'account_' + clean);
  }
  return leaseSet;
}

/** @param {{ grantId: string, granteeUserId: string, leaseSet: Set<string> }} filter @param {string} id @param {{ actorUserId: string, grantId: string | null }} meta */
function matchesRevokedTarget(filter, id, meta) {
  return Boolean(
    (filter.grantId && meta.grantId === filter.grantId)
    || (filter.granteeUserId && meta.actorUserId === filter.granteeUserId)
    || filter.leaseSet.has(id),
  );
}

/** @param {any} request @param {any} state @param {boolean} allowCrossAccount */
function isAuthorizedActor(request, state, allowCrossAccount) {
  const accessKind = request.params?.accessKind === 'grant' ? 'grant' : 'own';
  if (accessKind === 'own') return request.actorUserId === state.user?.id;
  const grantId = typeof request.params?.grantId === 'string' ? request.params.grantId.trim() : '';
  return Boolean(
    allowCrossAccount && grantId
    && typeof request.actorUserId === 'string' && request.actorUserId.trim()
    && request.actorUserId !== state.user?.id,
  );
}

/** @param {Record<string, unknown>} input */
function buildInviteRequestBody(input) {
  /** @type {Record<string, any>} */
  const body = {};
  if (typeof input.deviceId === 'string' && input.deviceId.trim()) body.deviceId = input.deviceId.trim();
  if (typeof input.targetIdentifier === 'string' && input.targetIdentifier.trim()) body.targetIdentifier = input.targetIdentifier.trim();
  if (typeof input.note === 'string' && input.note.trim()) body.note = input.note.trim();
  const hours = Number(input.expiresInHours);
  if (Number.isFinite(hours) && hours > 0) body.expiresInHours = hours;
  return body;
}

/** @param {unknown} value @param {string} label */
function requireNonEmptyParam(value, label) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean) throw new Error(`Missing ${label}`);
  return clean;
}

/**
 * Host opt-in is bound to the signed-in identity. Each controller has a
 * different in-memory key. Only its wrapped value travels over the tunnel.
 * @param {{remote: any, getCloud: () => any, loadConfig: () => any, saveConfig: (patch: any) => any, openWindow?: typeof openAccountWindow}} deps
 */
function createAccountRemote({ remote, getCloud, loadConfig, saveConfig, openWindow = openAccountWindow }) {
  /** @type {Map<string, { expires: number, actorUserId: string, grantId: string | null }>} */
  const leases = new Map();
  /** @type {Map<string, { connected: boolean, aborted: boolean, grantId: string, ready: Promise<void>, close: () => void, focus: () => void }>} */
  const windows = new Map();
  let owner = '';
  let publishedId = '';
  let sharing = false;
  let allowCrossAccount = false;
  let disposed = false;
  let starting = false;
  let hostGeneration = 0;
  /** @type {{ id: string, seq: number, deadline: number, actorUserId: string, grantId: string | null, timer: NodeJS.Timeout, abort: () => void } | null} */
  let pendingConfirm = null;
  let confirmSeq = 0;
  let unsettledConfirms = 0;
  const cloud = () => getCloud();
  const current = () => cloud().getState();

  /** @param {string} value */
  function send(value) {
    const child = remote.daemon?.child;
    if (!child?.stdin?.writable || child.killed) throw createCloudError('DEVICE_OFFLINE', 'Remote service unavailable');
    passSecretToChild(child, 'account-remote', value);
  }

  /** @param {number | null} [expectedSeq] */
  function cancelPendingConfirm(expectedSeq = null) {
    if (!pendingConfirm) return;
    if (expectedSeq !== null && pendingConfirm.seq !== expectedSeq) return;
    const active = pendingConfirm;
    pendingConfirm = null;
    clearTimeout(active.timer);
    active.abort();
  }

  function closeAllWindows() {
    for (const entry of [...windows.values()]) entry.close();
  }

  function resetHost() {
    hostGeneration += 1;
    cancelPendingConfirm();
    const child = remote.daemon?.child;
    if (leases.size && child?.stdin?.writable && !child.killed) send('reset');
    leases.clear();
  }

  /** @param {string} id */
  function closeLease(id) {
    if (!leases.has(id)) return;
    const child = remote.daemon?.child;
    if (child?.stdin?.writable && !child.killed) send('close ' + id);
    leases.delete(id);
  }

  function revokeCrossAccountLeases() {
    if (pendingConfirm?.grantId) {
      hostGeneration += 1;
      cancelPendingConfirm();
    }
    for (const [id, meta] of [...leases.entries()]) {
      if (meta.grantId) closeLease(id);
    }
  }

  /** @param {Record<string, any>} frame */
  function handleRevoked(frame) {
    if (disposed || !frame || typeof frame !== 'object') return;
    const grantId = typeof frame.grantId === 'string' ? frame.grantId.trim() : '';
    const granteeUserId = typeof frame.granteeUserId === 'string' ? frame.granteeUserId.trim() : '';
    const leaseSet = collectRevokedLeaseSet(frame.leaseIds);
    if (!grantId && !granteeUserId && leaseSet.size === 0) return;
    const filter = { grantId, granteeUserId, leaseSet };
    if (pendingConfirm && matchesRevokedTarget(filter, pendingConfirm.id, pendingConfirm)) {
      hostGeneration += 1;
      cancelPendingConfirm();
    }
    for (const [id, meta] of [...leases.entries()]) {
      if (matchesRevokedTarget(filter, id, meta)) closeLease(id);
    }
  }

  /** @param {any} state @param {any} config */
  function availableHost(state, config) {
    const enabled = state.tunnelConnected && state.trustMode?.sealIntact === true
      && !state.trustMode.lockedToEnforce && !state.trustMode.tamperDetected && !state.trustMode.keychainUnavailable
      && remote.daemon && remote.pairing?.url && remote.relayState?.connected && usesSecureRelay(config);
    return enabled ? state.deviceState?.deviceId || '' : '';
  }

  function sync() {
    if (disposed) return;
    const state = current();
    const key = accountKey(state);
    if (owner !== key) {
      resetHost();
      owner = key;
      closeAllWindows();
    }
    const config = loadConfig();
    sharing = Boolean(key && config.remoteAccountOwner === key && config.remoteEnabled && config.remoteMode === 'relay');
    const nextCrossAccount = Boolean(sharing && config.remoteAllowCrossAccount === true && config.remoteCrossAccountOwner === key);
    if (allowCrossAccount && !nextCrossAccount) revokeCrossAccountLeases();
    allowCrossAccount = nextCrossAccount;
    const id = sharing ? availableHost(state, config) : '';
    if (id !== publishedId) {
      resetHost();
      publishedId = id;
      cloud().tunnelPool.publishAccountRemote(id || null);
    }
  }

  /** @param {any} request */
  function assertAuthorized(request) {
    sync();
    const state = current();
    const baseOk = !disposed && Boolean(publishedId) && request.deviceId === publishedId
      && request.subject === state.user?.id && request.serverOrigin === state.serverOrigin
      && request.spaceId === state.activeSpaceId && request.permissionTier === 'computer-use'
      && /^[0-9a-f-]{36}$/.test(request.params?.leaseId);
    if (!baseOk || !isAuthorizedActor(request, state, allowCrossAccount)) {
      throw createCloudError('DEVICE_TRUST_DENIED', 'Account remote access unavailable');
    }
  }

  /**
   * Sharing, account identity and the pending request can change while the native dialog is open.
   * Cancelling or timing out releases the slot immediately while stale modal resolutions remain ignored.
   * @param {string} id
   * @param {any} request
   * @param {(opts?: { signal?: AbortSignal }) => Promise<{tier: string, decision: string}>} authorizeOpen
   */
  async function confirmOpen(id, request, authorizeOpen) {
    const { publicKey } = request.params;
    const actorUserId = String(request.actorUserId || '');
    const grantId = request.params?.accessKind === 'grant' ? String(request.params?.grantId || '').trim() : null;
    const generation = hostGeneration;
    const seq = ++confirmSeq;
    const deadline = Date.now() + ACCOUNT_REMOTE_OPEN_TIMEOUT;
    const controller = new AbortController();
    let cancelled = false;
    /** @type {(error: Error) => void} */
    let rejectCancel = () => {};
    const cancelPromise = new Promise((_, reject) => { rejectCancel = reject; });
    const abort = () => {
      if (cancelled) return;
      cancelled = true;
      controller.abort();
      rejectCancel(createCloudError('DEVICE_TRUST_DENIED', 'Remote connection approval expired'));
    };
    const timer = setTimeout(() => cancelPendingConfirm(seq), ACCOUNT_REMOTE_OPEN_TIMEOUT);
    timer.unref?.();
    pendingConfirm = { id, seq, deadline, actorUserId, grantId, timer, abort };
    unsettledConfirms += 1;
    /** @type {Promise<{tier: string, decision: string}>} */
    let authPromise;
    try {
      authPromise = Promise.resolve(authorizeOpen({ signal: controller.signal }));
    } catch (error) {
      authPromise = Promise.reject(error);
    }
    void authPromise.then(() => undefined, () => undefined).finally(() => {
      unsettledConfirms = Math.max(0, unsettledConfirms - 1);
    });
    try {
      const gate = await Promise.race([authPromise, cancelPromise]);
      assertAuthorized(request);
      if (cancelled || gate.tier !== 'computer-use' || gate.decision !== 'allow-once'
        || generation !== hostGeneration || Date.now() >= deadline) {
        throw createCloudError('DEVICE_TRUST_DENIED', 'Remote connection approval expired');
      }
      return grant(id, publicKey, actorUserId, grantId);
    } finally {
      clearTimeout(timer);
      if (pendingConfirm?.seq === seq) pendingConfirm = null;
    }
  }

  /** @param {string} id @param {string} actorUserId */
  function closeOwnedLease(id, actorUserId) {
    if (pendingConfirm?.id === id) {
      if (pendingConfirm.actorUserId !== actorUserId) throw createCloudError('DEVICE_TRUST_DENIED', 'Invalid or expired connection');
      hostGeneration += 1;
      cancelPendingConfirm();
    }
    const existing = leases.get(id);
    if (existing) {
      if (existing.actorUserId !== actorUserId) throw createCloudError('DEVICE_TRUST_DENIED', 'Invalid or expired connection');
      send('close ' + id);
      leases.delete(id);
    }
    return { closed: true };
  }

  /** @param {string} id @param {string} actorUserId @param {string | null} reqGrantId @param {number} now */
  function renewOwnedLease(id, actorUserId, reqGrantId, now) {
    const existing = leases.get(id);
    if (!existing) return null;
    if (existing.actorUserId !== actorUserId || existing.grantId !== reqGrantId) {
      throw createCloudError('DEVICE_TRUST_DENIED', 'Invalid or expired connection');
    }
    send('renew ' + id);
    leases.set(id, { ...existing, expires: now + ACCOUNT_REMOTE_TTL });
    return { renewed: true };
  }

  /**
   * Only a new connection can mint a secret. Renewal retains the approved channel key.
   * @param {any} request
   * @param {(opts?: { signal?: AbortSignal }) => Promise<{tier: string, decision: string}>} authorizeOpen
   */
  async function dispatch(request, authorizeOpen) {
    assertAuthorized(request);
    const { action, leaseId, publicKey } = request.params;
    const actorUserId = String(request.actorUserId || '');
    const reqGrantId = request.params?.accessKind === 'grant' ? String(request.params?.grantId || '').trim() : null;
    const id = 'account_' + leaseId;
    if (action === 'close') return closeOwnedLease(id, actorUserId);
    const now = Date.now();
    if (pendingConfirm && now >= pendingConfirm.deadline) cancelPendingConfirm();
    for (const [entry, meta] of leases) if (meta.expires <= now) leases.delete(entry);
    if (action === 'renew') {
      const renewed = renewOwnedLease(id, actorUserId, reqGrantId, now);
      if (renewed) return renewed;
    }
    if (action !== 'open' || pendingConfirm || unsettledConfirms >= MAX_UNSETTLED_CONFIRMS
      || leases.has(id) || leases.size >= 32 || typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{342}$/.test(publicKey)) {
      throw createCloudError('DEVICE_TRUST_DENIED', 'Invalid or expired connection');
    }
    return confirmOpen(id, request, authorizeOpen);
  }

  /** @param {string} id @param {string} publicKey @param {string} actorUserId @param {string | null} grantId */
  function grant(id, publicKey, actorUserId, grantId) {
    const url = new URL(remote.pairing.url);
    const offer = JSON.parse(Buffer.from(url.hash.slice('#offer='.length), 'base64url').toString('utf8'));
    if (!offer.serverId || !offer.daemonPublicKeyB64 || !offer.relay?.endpoint || !offer.relay.useTls) {
      throw createCloudError('DEVICE_OFFLINE', 'Secure relay unavailable');
    }
    const key = randomBytes(32).toString('base64url');
    const receiver = createPublicKey({ key: { kty: 'RSA', n: publicKey, e: 'AQAB' }, format: 'jwk' });
    const wrapped = publicEncrypt({ key: receiver, oaepHash: 'sha256' }, Buffer.from(key)).toString('base64');
    send('open ' + id + ' ' + key);
    leases.set(id, { expires: Date.now() + ACCOUNT_REMOTE_TTL, actorUserId, grantId });
    return { deviceId: id, serverId: offer.serverId, daemonPublicKeyB64: offer.daemonPublicKeyB64,
      relayEndpoint: offer.relay.endpoint, useTls: true, wrapped };
  }

  /** @param {string} key */
  function assertCurrent(key) {
    if (disposed || !key || owner !== key || accountKey(current()) !== key) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Account changed');
    }
  }

  /** @param {string} key */
  async function computers(key) {
    const reply = await cloud().accountRemote();
    assertCurrent(key);
    const state = current();
    const local = new Set([state.deviceState?.deviceId]);
    // A desktop has a separate registration for each space it has opened.
    for (const device of cloud().deviceStore.listDevices({ currentUserId: state.user.id, serverOrigin: state.serverOrigin })) {
      local.add(device.deviceId);
    }
    return reply.items.filter((/** @type {any} */ row) => row.deviceId && !local.has(row.deviceId))
      .map((/** @type {any} */ row) => ({
        id: row.deviceId,
        name: row.name,
        platform: PLATFORM_NAMES.get(row.platform) ?? row.platform,
        online: row.online === true,
        available: row.available === true,
        connected: windows.get(row.deviceId)?.connected === true,
        ownership: row.ownership === 'shared' ? 'shared' : 'own',
        ownerUserId: typeof row.ownerUserId === 'string' ? row.ownerUserId : '',
        ownerName: typeof row.ownerName === 'string' ? row.ownerName : '',
        ownerUsername: typeof row.ownerUsername === 'string' ? row.ownerUsername : '',
        grantId: typeof row.grantId === 'string' ? row.grantId : '',
      }));
  }

  /** @param {string} key */
  async function enableSharing(key) {
    const previous = loadConfig();
    if (!usesSecureRelay(previous)) throw new Error('Secure relay required');
    if (!previous.remoteEnabled || previous.remoteMode !== 'relay' || !remote.daemon) {
      saveConfig({ remoteEnabled: true, remoteMode: 'relay' });
      try {
        await remote.sync();
      } catch (error) {
        saveConfig({ remoteEnabled: previous.remoteEnabled, remoteMode: previous.remoteMode });
        await remote.sync().catch(() => { /* Keep the original startup error if restoring the daemon fails. */ });
        throw error;
      }
    }
    assertCurrent(key);
    const config = loadConfig();
    if (!config.remoteEnabled || config.remoteMode !== 'relay' || !usesSecureRelay(config)) {
      throw new Error('Remote service stopped');
    }
    saveConfig(previous.remoteAccountOwner === key
      ? { remoteAccountOwner: key }
      : { remoteAccountOwner: key, remoteAllowCrossAccount: false, remoteCrossAccountOwner: '' });
  }

  /** @param {string} key @param {string} deviceId */
  async function connectComputer(key, deviceId) {
    const existing = windows.get(deviceId);
    if (existing) {
      await existing.ready;
      if (windows.get(deviceId) === existing && !existing.aborted) existing.focus();
      return;
    }
    /** @type {ReturnType<typeof openAccountWindow> | null} */
    let win = null;
    const entry = {
      connected: false,
      aborted: false,
      grantId: '',
      ready: Promise.resolve(),
      close() {
        entry.aborted = true;
        entry.connected = false;
        if (windows.get(deviceId) === entry) windows.delete(deviceId);
        win?.close();
      },
      focus() {
        win?.focus();
      },
    };
    windows.set(deviceId, entry);
    const assertLive = () => {
      assertCurrent(key);
      if (entry.aborted || windows.get(deviceId) !== entry) {
        throw createCloudError('CLOUD_SESSION_CHANGED', 'Remote connection closed');
      }
    };
    entry.ready = (async () => {
      try {
        const row = (await computers(key)).find((/** @type {any} */ item) => item.id === deviceId);
        assertLive();
        if (!row?.available) throw new Error('Computer unavailable');
        entry.grantId = row.grantId || '';
        const sameAccount = () => Boolean(key && owner === key && accountKey(current()) === key);
        const opened = openWindow({
          name: row.name,
          request: async body => {
            if (body?.action === 'close') {
              if (!sameAccount()) return { closed: true };
              return await cloud().accountRemote(deviceId, body);
            }
            assertLive();
            const result = await cloud().accountRemote(deviceId, body);
            if (body?.action === 'open' && (entry.aborted || windows.get(deviceId) !== entry) && sameAccount()) {
              await cloud().accountRemote(deviceId, { action: 'close', leaseId: body.leaseId })
                .catch(() => { /* The host expires unreachable clients. */ });
            }
            assertLive();
            return result;
          },
          onClosed: () => {
            entry.aborted = true;
            entry.connected = false;
            if (windows.get(deviceId) === entry) windows.delete(deviceId);
          },
        });
        win = opened;
        opened.ready.catch(() => { /* Rejected ready is observed below or after early close. */ });
        assertLive();
        await opened.ready;
        assertLive();
        entry.connected = true;
      } catch (error) {
        entry.close();
        throw error;
      }
    })();
    return await entry.ready;
  }

  /** @param {string} key @param {boolean} enabled */
  async function setCrossAccountEnabled(key, enabled) {
    if (starting) throw new Error('Remote settings are being updated');
    starting = true;
    try {
      if (enabled) {
        if (!sharing) await enableSharing(key);
        saveConfig({ remoteAllowCrossAccount: true, remoteCrossAccountOwner: key });
      } else {
        saveConfig({ remoteAllowCrossAccount: false, remoteCrossAccountOwner: '' });
      }
      sync();
      return { allowCrossAccount };
    } finally { starting = false; }
  }

  /** @param {string} key @param {string} action @param {Record<string, unknown>} input */
  async function handleCrossAccountControl(key, action, input) {
    if (action === 'set-cross-account') return await setCrossAccountEnabled(key, input.enabled === true);
    if (action === 'create-invite') return await cloud().createAccountRemoteInvitation(buildInviteRequestBody(input));
    if (action === 'revoke-invite') return await cloud().revokeAccountRemoteInvitation(requireNonEmptyParam(input.invitationId, 'invitationId'));
    if (action === 'accept-invite') return await cloud().acceptAccountRemoteInvitation({ code: requireNonEmptyParam(input.code, 'invite code') });
    const grantId = requireNonEmptyParam(input.grantId, 'grantId');
    const result = await cloud().revokeAccountRemoteGrant(grantId);
    handleRevoked({ grantId });
    for (const entry of [...windows.values()]) {
      if (entry.grantId === grantId) entry.close();
    }
    return result;
  }

  /** @param {string} key */
  async function listControlState(key) {
    if (!key) return { signedIn: false, devices: [] };
    // Even during a cloud outage the local stop-sharing control must be reachable.
    const accessPromise = typeof cloud().accountRemoteAccess === 'function'
      ? cloud().accountRemoteAccess().catch(() => null)
      : Promise.resolve(null);
    const [devices, access] = await Promise.all([computers(key).catch(() => null), accessPromise]);
    assertCurrent(key);
    const state = current();
    const user = state.user;
    return {
      signedIn: true, sharing, allowCrossAccount, ready: Boolean(publishedId),
      currentDeviceId: state.deviceState?.deviceId || '',
      devices: devices ?? [],
      access: access ?? { invitations: [], outgoingGrants: [], incomingGrants: [] },
      unavailable: devices === null,
      name: user.displayName || user.username || user.email,
    };
  }

  /** @param {Record<string, unknown>} input */
  async function control(input) {
    const action = typeof input?.action === 'string' ? input.action : '';
    const deviceId = typeof input?.deviceId === 'string' ? input.deviceId : '';
    sync();
    const key = owner;
    if (action === 'list') return await listControlState(key);
    assertCurrent(key);
    if (action === 'enable' || action === 'disable') {
      if (starting) throw new Error('Remote settings are being updated');
      starting = true;
      try {
        if (action === 'enable') await enableSharing(key);
        else saveConfig({ remoteAccountOwner: '', remoteAllowCrossAccount: false, remoteCrossAccountOwner: '' });
        sync();
        return;
      } finally { starting = false; }
    }
    if (['set-cross-account', 'create-invite', 'revoke-invite', 'accept-invite', 'revoke-grant'].includes(action)) {
      return await handleCrossAccountControl(key, action, input);
    }
    if (!deviceId) throw new Error('Missing computer');
    if (action === 'disconnect') return windows.get(deviceId)?.close();
    if (action !== 'connect') throw new Error('Unknown remote action');
    return await connectComputer(key, deviceId);
  }

  function start() {
    const unsubscribe = cloud().onStateChanged(sync);
    remote.on('listening', sync);
    return () => {
      unsubscribe();
      remote.off('listening', sync);
      disposed = true;
      resetHost();
      closeAllWindows();
    };
  }
  return { start, dispatch, control, handleRevoked };
}

module.exports = { createAccountRemote };
