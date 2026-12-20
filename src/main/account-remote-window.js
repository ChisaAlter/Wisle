'use strict';

const { randomUUID, generateKeyPair, privateDecrypt } = require('node:crypto');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const { resolveMobileWebRoot, resolveSpaAsset } = require('./mobile-web');
const { ACCOUNT_REMOTE_TTL } = require('./account-remote-leases');

const ORIGIN = 'https://wisle-remote.invalid';

/**
 * Use the bundled remote UI in a private, non-persistent partition. Only the
 * local page can read the temporary credential. No account tokens enter it.
 * @param {{name: string, request: (body: Record<string, string>) => Promise<any>, onClosed: () => void, electron?: Pick<typeof import('electron'), 'BrowserWindow' | 'session'>}} options
 */
function openAccountWindow({ name, request, onClosed, electron }) {
  const { BrowserWindow, session } = electron || require('electron');
  const leaseId = randomUUID();
  const partition = session.fromPartition('account-remote-' + leaseId, { cache: false });
  const window = new BrowserWindow({
    title: name + ' · Wisle', width: 960, height: 780, minWidth: 360, minHeight: 480, show: false,
    webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  let closed = false;
  let openRequested = false;
  /** @type {((connected: boolean) => void) | undefined} */
  let reportConnection;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let lastRenewal = Date.now();
  /** @type {Record<string, string> | undefined} */
  let connection;
  const close = () => { if (!window.isDestroyed()) window.destroy(); };
  const focus = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  const release = () => request({ action: 'close', leaseId }).catch(() => { /* The host expires unreachable clients. */ });
  window.once('closed', () => {
    closed = true;
    reportConnection?.(false);
    clearTimeout(timer);
    connection = undefined;
    partition.protocol.unhandle('https');
    if (openRequested) void release();
    onClosed();
  });
  partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('page-title-updated', event => event.preventDefault());
  window.webContents.on('render-process-gone', close);
  partition.protocol.handle('https', async req => {
    const url = new URL(req.url);
    if (url.origin !== ORIGIN || closed) return new Response(null, { status: 403 });
    if (url.pathname === '/account-connection' && req.method === 'POST') {
      reportConnection?.(url.searchParams.get('status') === 'connected');
      return new Response(null, { status: 204 });
    }
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    if (url.pathname === '/account-connection') {
      if (!connection) return new Response(null, { status: 410 });
      const payload = connection;
      connection = undefined;
      return Response.json(payload, { headers: { 'cache-control': 'no-store' } });
    }
    const asset = resolveSpaAsset(resolveMobileWebRoot(), url.pathname);
    if (!asset) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(await fs.readFile(asset.file)), { headers: {
      'content-type': asset.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; connect-src 'self' wss:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    } });
  });

  async function renew() {
    if (closed) return;
    try {
      const result = await request({ action: 'renew', leaseId });
      if (!result?.renewed) return close();
      lastRenewal = Date.now();
    } catch (error) {
      const status = /** @type {any} */ (error)?.status;
      if (status >= 400 && status < 500 || Date.now() - lastRenewal > ACCOUNT_REMOTE_TTL - 15000) return close();
    }
    if (!closed) {
      timer = setTimeout(renew, 20000);
      timer.unref?.();
    }
  }

  async function start() {
    const pair = await promisify(generateKeyPair)('rsa', { modulusLength: 2048 });
    if (closed) throw new Error('Computer connection closed');
    const publicKey = pair.publicKey.export({ format: 'jwk' }).n;
    if (!publicKey) throw new Error('Remote key unavailable');
    openRequested = true;
    const result = await request({ action: 'open', leaseId, publicKey });
    // A close sent while approval was pending may have arrived before open.
    if (closed) {
      await release();
      throw new Error('Computer connection closed');
    }
    if (result?.deviceId !== 'account_' + leaseId || !result.useTls) throw new Error('Invalid remote response');
    const secret = privateDecrypt({ key: pair.privateKey, oaepHash: 'sha256' }, Buffer.from(result.wrapped, 'base64'));
    if (closed) {
      await release();
      throw new Error('Computer connection closed');
    }
    connection = { deviceId: result.deviceId, serverId: result.serverId, daemonPublicKeyB64: result.daemonPublicKeyB64,
      relayEndpoint: result.relayEndpoint, useTls: result.useTls, deviceSecret: secret.toString('utf8') };
    lastRenewal = Date.now();
    timer = setTimeout(renew, 20000);
    timer.unref?.();
    // Page load completes before the relay challenge and the remote handshake.
    const connected = new Promise(resolve => { reportConnection = resolve; });
    const timeout = setTimeout(() => reportConnection?.(false), 35000);
    timeout.unref?.();
    try {
      void window.loadURL(ORIGIN + '/').catch(() => reportConnection?.(false));
      if (!await connected || closed) throw new Error('Computer connection failed');
      focus();
    } finally {
      clearTimeout(timeout);
      connection = undefined;
      reportConnection = undefined;
    }
  }
  return { close, focus, ready: start() };
}

module.exports = { openAccountWindow };
