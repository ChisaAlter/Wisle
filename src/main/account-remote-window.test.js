'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createPublicKey, publicEncrypt, randomBytes } = require('node:crypto');
const { openAccountWindow } = require('./account-remote-window');

function createFakeElectron() {
  /** @type {((req: { url: string, method: string }) => Promise<Response>) | null} */
  let httpsHandler = null;
  let unhandleCount = 0;
  /** @type {any} */
  let lastWindow = null;

  class FakeBrowserWindow extends EventEmitter {
    /** @param {any} opts */
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.shown = false;
      this.focused = false;
      this.loadedUrls = /** @type {string[]} */ ([]);
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: () => {},
      });
      lastWindow = this;
    }

    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    restore() {}
    show() { this.shown = true; }
    focus() { this.focused = true; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }

    /** @param {string} url */
    async loadURL(url) {
      this.loadedUrls.push(url);
      if (this.onLoadURL) await this.onLoadURL(url);
    }
  }

  const electron = {
    BrowserWindow: FakeBrowserWindow,
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        protocol: {
          handle: (/** @type {string} */ scheme, /** @type {any} */ fn) => {
            if (scheme === 'https') httpsHandler = fn;
          },
          unhandle: (/** @type {string} */ scheme) => {
            if (scheme === 'https') {
              unhandleCount += 1;
              httpsHandler = null;
            }
          },
        },
      }),
    },
  };

  return {
    electron,
    getHandler: () => httpsHandler,
    getWindow: () => lastWindow,
    getUnhandleCount: () => unhandleCount,
  };
}

/** @param {string} leaseId @param {string} publicKey @param {string} secret */
function makeOpenReply(leaseId, publicKey, secret) {
  const receiver = createPublicKey({ key: { kty: 'RSA', n: publicKey, e: 'AQAB' }, format: 'jwk' });
  const wrapped = publicEncrypt({ key: receiver, oaepHash: 'sha256' }, Buffer.from(secret)).toString('base64');
  return {
    deviceId: 'account_' + leaseId,
    serverId: 'srv-1',
    daemonPublicKeyB64: 'daemon-pub',
    relayEndpoint: 'relay.example:443',
    useTls: true,
    wrapped,
  };
}

test('GET /account-connection serves the decrypted secret once and returns 410 on repeat reads', async () => {
  const fake = createFakeElectron();
  const secret = randomBytes(32).toString('base64url');
  let closedCalled = 0;
  /** @type {Array<Record<string, string>>} */
  const requests = [];
  const win = openAccountWindow({
    name: 'Studio',
    electron: fake.electron,
    onClosed: () => { closedCalled += 1; },
    request: async (body) => {
      requests.push(body);
      if (body.action === 'open') return makeOpenReply(body.leaseId, body.publicKey, secret);
      return { ok: true };
    },
  });

  fake.getWindow().onLoadURL = async () => {
    const handler = fake.getHandler();
    assert.ok(handler);
    const first = await handler({ url: 'https://wisle-remote.invalid/account-connection', method: 'GET' });
    assert.equal(first.status, 200);
    const payload = await first.json();
    assert.equal(payload.deviceSecret, secret);
    assert.equal(payload.serverId, 'srv-1');

    const second = await handler({ url: 'https://wisle-remote.invalid/account-connection', method: 'GET' });
    assert.equal(second.status, 410);

    const report = await handler({ url: 'https://wisle-remote.invalid/account-connection?status=connected', method: 'POST' });
    assert.equal(report.status, 204);
  };

  await win.ready;
  assert.equal(fake.getWindow().focused, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].action, 'open');

  win.close();
  assert.equal(closedCalled, 1);
  assert.equal(fake.getUnhandleCount(), 1);
  assert.equal(requests.some((r) => r.action === 'close'), true);
});

test('closing during key generation rejects ready instead of resolving silently', async () => {
  const fake = createFakeElectron();
  /** @type {Array<Record<string, string>>} */
  const requests = [];
  const win = openAccountWindow({
    name: 'Studio',
    electron: fake.electron,
    onClosed: () => {},
    request: async (body) => {
      requests.push(body);
      return {};
    },
  });
  win.close();
  await assert.rejects(win.ready, /Computer connection closed/);
  assert.equal(requests.length, 0);
});

test('closing while open is awaiting host approval releases the lease and rejects ready', async () => {
  const fake = createFakeElectron();
  const secret = randomBytes(32).toString('base64url');
  /** @type {Array<Record<string, string>>} */
  const requests = [];
  /** @type {(value: any) => void} */
  let resolveOpen = () => {};
  const openEntered = new Promise((resolve) => {
    const win = openAccountWindow({
      name: 'Studio',
      electron: fake.electron,
      onClosed: () => {},
      request: async (body) => {
        requests.push(body);
        if (body.action === 'open') {
          resolve({ win, body });
          return await new Promise((done) => { resolveOpen = done; });
        }
        return { closed: true };
      },
    });
  });

  const { win, body } = await openEntered;
  win.close();
  resolveOpen(makeOpenReply(body.leaseId, body.publicKey, secret));
  await assert.rejects(win.ready, /Computer connection closed/);
  assert.equal(fake.getWindow().loadedUrls.length, 0);
  assert.equal(requests.filter((r) => r.action === 'close' && r.leaseId === body.leaseId).length >= 1, true);
});
