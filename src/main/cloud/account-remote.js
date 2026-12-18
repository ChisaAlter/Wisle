'use strict';

const { createPublicKey, publicEncrypt, randomBytes } = require('node:crypto');
const { passSecretToChild } = require('../../shared/secret');
const { createCloudError } = require('./crypto-envelope');
const { ACCOUNT_REMOTE_TTL, ACCOUNT_REMOTE_OPEN_TIMEOUT } = require('../account-remote-leases');
const { openAccountWindow } = require('../account-remote-window');

const PLATFORM_NAMES = new Map([['darwin', 'macOS'], ['win32', 'Windows'], ['linux', 'Linux']]);

/** @param {any} state */
function accountKey(state) {
  return state?.signedIn && state.user?.id && state.serverOrigin
    ? JSON.stringify([state.serverOrigin, state.user.id]) : '';
}

/**
 * Host opt-in is bound to the signed-in identity. Each controller has a
 * different in-memory key. Only its wrapped value travels over the tunnel.
 * @param {{remote: any, getCloud: () => any, loadConfig: () => any, saveConfig: (patch: any) => any, openWindow?: typeof openAccountWindow}} deps
 */
function createAccountRemote({ remote, getCloud, loadConfig, saveConfig, openWindow = openAccountWindow }) {
  /** @type {Map<string, number>} */
  const leases = new Map();
  /** @type {Map<string, ReturnType<typeof openAccountWindow> & { connected: boolean }>} */
  const windows = new Map();
  let owner = '';
  let publishedId = '';
  let sharing = false;
  let disposed = false;
  let starting = false;
  let hostGeneration = 0;
  let confirmingId = '';
  const cloud = () => getCloud();
  const current = () => cloud().getState();

  /** @param {string} value */
  function send(value) {
    const child = remote.daemon?.child;
    if (!child?.stdin?.writable || child.killed) throw createCloudError('DEVICE_OFFLINE', 'Remote service unavailable');
    passSecretToChild(child, 'account-remote', value);
  }

  function resetHost() {
    hostGeneration += 1;
    const child = remote.daemon?.child;
    if (leases.size && child?.stdin?.writable && !child.killed) send('reset');
    leases.clear();
  }

  /** @param {any} state @param {any} config */
  function availableHost(state, config) {
    const enabled = state.tunnelConnected && state.trustMode?.sealIntact === true
      && !state.trustMode.lockedToEnforce && !state.trustMode.tamperDetected && !state.trustMode.keychainUnavailable
      && remote.daemon && remote.pairing?.url && remote.relayState?.connected && config.remoteRelayUseTls !== false;
    return enabled ? state.deviceState?.deviceId || '' : '';
  }

  function sync() {
    if (disposed) return;
    const state = current();
    const key = accountKey(state);
    if (owner !== key) {
      resetHost();
      owner = key;
      for (const window of windows.values()) window.close();
    }
    const config = loadConfig();
    sharing = Boolean(key && config.remoteAccountOwner === key && config.remoteEnabled && config.remoteMode === 'relay');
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
    if (disposed || !publishedId || request.deviceId !== publishedId || request.actorUserId !== state.user?.id
      || request.subject !== state.user.id || request.serverOrigin !== state.serverOrigin || request.spaceId !== state.activeSpaceId
      || request.permissionTier !== 'computer-use' || !/^[0-9a-f-]{36}$/.test(request.params?.leaseId)) {
      throw createCloudError('DEVICE_TRUST_DENIED', 'Account remote access unavailable');
    }
  }

  /**
   * Sharing, account identity and the pending request can change while the native dialog is open.
   * @param {string} id
   * @param {any} request
   * @param {() => Promise<{tier: string, decision: string}>} authorizeOpen
   */
  async function confirmOpen(id, request, authorizeOpen) {
    const { publicKey } = request.params;
    const generation = hostGeneration;
    const deadline = Date.now() + ACCOUNT_REMOTE_OPEN_TIMEOUT;
    confirmingId = id;
    try {
      const gate = await authorizeOpen();
      assertAuthorized(request);
      if (gate.tier !== 'computer-use' || gate.decision !== 'allow-once'
        || generation !== hostGeneration || Date.now() >= deadline) {
        throw createCloudError('DEVICE_TRUST_DENIED', 'Remote connection approval expired');
      }
      return grant(id, publicKey);
    } finally {
      confirmingId = '';
    }
  }

  /**
   * Only a new connection can mint a secret. Renewal retains the approved channel key.
   * @param {any} request
   * @param {() => Promise<{tier: string, decision: string}>} authorizeOpen
   */
  async function dispatch(request, authorizeOpen) {
    assertAuthorized(request);
    const { action, leaseId, publicKey } = request.params;
    const id = 'account_' + leaseId;
    if (action === 'close') {
      if (confirmingId === id) hostGeneration += 1;
      if (leases.has(id)) send('close ' + id);
      leases.delete(id);
      return { closed: true };
    }
    const now = Date.now();
    for (const [entry, expires] of leases) if (expires <= now) leases.delete(entry);
    if (action === 'renew' && leases.has(id)) {
      send('renew ' + id);
      leases.set(id, now + ACCOUNT_REMOTE_TTL);
      return { renewed: true };
    }
    if (action !== 'open' || confirmingId || leases.has(id) || leases.size >= 32 || typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{342}$/.test(publicKey)) {
      throw createCloudError('DEVICE_TRUST_DENIED', 'Invalid or expired connection');
    }
    return confirmOpen(id, request, authorizeOpen);
  }

  /** @param {string} id @param {string} publicKey */
  function grant(id, publicKey) {
    const url = new URL(remote.pairing.url);
    const offer = JSON.parse(Buffer.from(url.hash.slice('#offer='.length), 'base64url').toString('utf8'));
    if (!offer.serverId || !offer.daemonPublicKeyB64 || !offer.relay?.endpoint || !offer.relay.useTls) {
      throw createCloudError('DEVICE_OFFLINE', 'Secure relay unavailable');
    }
    const key = randomBytes(32).toString('base64url');
    const receiver = createPublicKey({ key: { kty: 'RSA', n: publicKey, e: 'AQAB' }, format: 'jwk' });
    const wrapped = publicEncrypt({ key: receiver, oaepHash: 'sha256' }, Buffer.from(key)).toString('base64');
    send('open ' + id + ' ' + key);
    leases.set(id, Date.now() + ACCOUNT_REMOTE_TTL);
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
      .map((/** @type {any} */ row) => ({ id: row.deviceId, name: row.name, platform: PLATFORM_NAMES.get(row.platform) ?? row.platform,
        online: row.online === true, available: row.available === true, connected: windows.get(row.deviceId)?.connected === true }));
  }

  /** @param {string} key */
  async function enableSharing(key) {
    const previous = loadConfig();
    if (previous.remoteRelayUseTls === false) throw new Error('Secure relay required');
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
    if (!config.remoteEnabled || config.remoteMode !== 'relay') throw new Error('Remote service stopped');
    saveConfig({ remoteAccountOwner: key });
  }

  /** @param {Record<string, unknown>} input */
  async function control({ action, deviceId = '' }) {
    sync();
    const key = owner;
    if (action === 'list') {
      if (!key) return { signedIn: false, devices: [] };
      // Even during a cloud outage the local stop-sharing control must be reachable.
      const devices = await computers(key).catch(() => null);
      assertCurrent(key);
      const user = current().user;
      return { signedIn: true, sharing, ready: Boolean(publishedId), devices: devices ?? [],
        unavailable: devices === null, name: user.displayName || user.username || user.email };
    }
    assertCurrent(key);
    if (action === 'enable' || action === 'disable') {
      if (starting) throw new Error('Remote settings are being updated');
      starting = true;
      try {
        if (action === 'enable') {
          await enableSharing(key);
        } else {
          saveConfig({ remoteAccountOwner: '' });
        }
        sync();
        return;
      } finally { starting = false; }
    }
    if (!deviceId || typeof deviceId !== 'string') throw new Error('Missing computer');
    if (action === 'disconnect') return windows.get(deviceId)?.close();
    if (action !== 'connect') throw new Error('Unknown remote action');
    const row = (await computers(key)).find((/** @type {any} */ item) => item.id === deviceId);
    if (!row?.available) throw new Error('Computer unavailable');
    const existing = windows.get(deviceId);
    if (existing) {
      await existing.ready;
      return existing.focus();
    }
    const win = openWindow({
      name: row.name,
      request: async body => {
        assertCurrent(key);
        const result = await cloud().accountRemote(deviceId, body);
        assertCurrent(key);
        return result;
      },
      onClosed: () => windows.delete(deviceId),
    });
    const entry = { ...win, connected: false };
    windows.set(deviceId, entry);
    try {
      await win.ready;
      entry.connected = true;
    } catch (error) {
      win.close();
      throw error;
    }
  }

  function start() {
    const unsubscribe = cloud().onStateChanged(sync);
    remote.on('listening', sync);
    return () => {
      unsubscribe();
      remote.off('listening', sync);
      disposed = true;
      resetHost();
      for (const window of windows.values()) window.close();
    };
  }
  return { start, dispatch, control };
}

module.exports = { createAccountRemote };
