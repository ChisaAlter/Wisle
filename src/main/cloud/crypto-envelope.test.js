'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { isLocalOrPrivateHost, normalizeServerOrigin } = require('./crypto-envelope');
const { buildTunnelWebSocketUrl } = require('./tunnel-protocol');
const { loadServerPreference } = require('./cloud-runtime-helpers');
const { createCloudRuntime } = require('./cloud-runtime');
const { registerCloudIpc } = require('./cloud-ipc');

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (/** @type {string} */ s) => Buffer.from(`dpapi:${s}`, 'utf8'),
    decryptString: (/** @type {Buffer} */ buf) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('dpapi:')) throw new Error('Bad seal ciphertext');
      return text.slice('dpapi:'.length);
    },
  };
}

test('isLocalOrPrivateHost classifies loopback and private/link-local hosts accurately', () => {
  for (const allowed of [
    'localhost',
    'LOCALHOST',
    '127.0.0.1',
    '127.0.0.2',
    '::1',
    '[::1]',
    '10.0.0.1',
    '10.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.1.100',
    '169.254.1.1',
  ]) {
    assert.equal(isLocalOrPrivateHost(allowed), true, `expected ${allowed} to be local/private`);
  }

  for (const denied of [
    'public.example.test',
    'whaleisle.net',
    '0.0.0.0',
    '::',
    '[::]',
    '1.1.1.1',
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '192.167.1.1',
    '192.169.1.1',
    '11.0.0.1',
  ]) {
    assert.equal(isLocalOrPrivateHost(denied), false, `expected ${denied} to be public/non-private`);
  }
});

test('normalizeServerOrigin enforces HTTPS for public hosts and rejects credentials and unspecified bind addresses', () => {
  assert.equal(normalizeServerOrigin('https://public.example.test'), 'https://public.example.test');
  assert.equal(normalizeServerOrigin('https://public.example.test:8443/path'), 'https://public.example.test:8443');
  assert.equal(normalizeServerOrigin('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(normalizeServerOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeServerOrigin('http://[::1]:8787'), 'http://[::1]:8787');
  assert.equal(normalizeServerOrigin('http://10.0.0.5:8787'), 'http://10.0.0.5:8787');
  assert.equal(normalizeServerOrigin('http://172.16.0.5:8787'), 'http://172.16.0.5:8787');
  assert.equal(normalizeServerOrigin('http://172.31.255.1:8787'), 'http://172.31.255.1:8787');
  assert.equal(normalizeServerOrigin('http://192.168.1.20:8787'), 'http://192.168.1.20:8787');

  for (const bad of [
    'http://public.example.test',
    'http://public.example.test:8787',
    'http://8.8.8.8:8787',
    'http://172.15.0.1:8787',
    'http://172.32.0.1:8787',
    'https://user:pass@public.example.test',
    'https://user@public.example.test',
    'https://:pass@public.example.test',
    'http://user:pass@127.0.0.1:8787',
    'http://0.0.0.0:8787',
    'https://0.0.0.0:8443',
    'http://[::]:8787',
    'https://[::]:8443',
    'ftp://public.example.test',
  ]) {
    assert.throws(
      () => normalizeServerOrigin(bad),
      (/** @type {any} */ err) => err && err.code === 'VALIDATION_ERROR',
      `expected VALIDATION_ERROR for ${bad}`,
    );
  }
});

test('buildTunnelWebSocketUrl enforces HTTPS for public origins while allowing loopback/private http', () => {
  assert.equal(
    buildTunnelWebSocketUrl('https://public.example.test'),
    'wss://public.example.test/api/v1/devices/tunnel',
  );
  assert.equal(
    buildTunnelWebSocketUrl('http://127.0.0.1:8787'),
    'ws://127.0.0.1:8787/api/v1/devices/tunnel',
  );
  assert.equal(
    buildTunnelWebSocketUrl('http://192.168.1.10:8787'),
    'ws://192.168.1.10:8787/api/v1/devices/tunnel',
  );
  for (const bad of [
    'http://public.example.test',
    'https://user:pass@public.example.test',
    'http://0.0.0.0:8787',
    'http://[::]:8787',
  ]) {
    assert.throws(
      () => buildTunnelWebSocketUrl(bad),
      (/** @type {any} */ err) => err && err.code === 'VALIDATION_ERROR',
      `expected VALIDATION_ERROR for ${bad}`,
    );
  }
});

test('loadServerPreference safely falls back when legacy persisted config stores a public http:// origin', async () => {
  await withOwnedTempDir('wisle-server-pref-', async (tmpDir) => {
    const prefPath = path.join(tmpDir, 'cloud-server.json');
    fs.writeFileSync(
      prefPath,
      JSON.stringify({ mode: 'self-hosted', serverOrigin: 'http://public.example.test' }),
      'utf8',
    );

    assert.deepEqual(
      loadServerPreference(tmpDir, 'https://whaleisle.net'),
      { mode: 'official', serverOrigin: 'https://whaleisle.net' },
    );
    assert.deepEqual(
      loadServerPreference(tmpDir, ''),
      { mode: 'self-hosted', serverOrigin: '' },
    );
  });
});

test('cloud IPC setServer and signInPassword reject public http:// origins with VALIDATION_ERROR and dispatch zero requests', async () => {
  await withOwnedTempDir('wisle-cloud-https-guard-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });

    /** @type {string[]} */
    const dispatchedUrls = [];
    const runtime = createCloudRuntime({
      userDataDir,
      officialOrigin: 'https://whaleisle.net',
      safeStorage: createFakeSafeStorage(),
      fetchImpl: async (url) => {
        dispatchedUrls.push(String(url));
        throw new Error(`Unexpected cleartext network request to ${String(url)}`);
      },
    });

    /** @type {Map<string, Function>} */
    const handlers = new Map();
    const unsubscribe = registerCloudIpc({
      cloudRuntime: runtime,
      registerChannel: ({ channel, handler }) => handlers.set(channel, handler),
    });

    try {
      await assert.rejects(
        () => handlers.get('shell:cloud-set-server')?.({}, {
          mode: 'self-hosted',
          serverOrigin: 'http://public.example.test',
          verify: false,
        }),
        (/** @type {any} */ err) => err && err.code === 'VALIDATION_ERROR',
      );

      await assert.rejects(
        () => handlers.get('shell:cloud-sign-in-password')?.({}, {
          email: 'marker@example.test',
          password: 'INERT_PASSWORD_MARKER',
          serverOrigin: 'http://public.example.test',
        }),
        (/** @type {any} */ err) => err && err.code === 'VALIDATION_ERROR',
      );

      assert.equal(dispatchedUrls.length, 0, 'zero cleartext requests must be dispatched');
    } finally {
      unsubscribe();
      await runtime.stop();
    }
  });
});
