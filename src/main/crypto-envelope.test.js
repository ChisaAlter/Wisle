'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir, atomicWriteFileSync } = require('../shared/fs-safe');
const { isLocalOrPrivateHost } = require('../shared/network-host');
const {
  DEFAULT_ENVELOPE_SCHEME,
  createCloudError,
  errorCodeOf,
  errorMessageOf,
  isPlainObject,
  resolveSafeStorage,
  canUseSafeStorage,
  encryptPayload,
  decryptEnvelope,
  statFileFingerprintSync,
  readFileNoFollowSync,
  assertRegularWriteTarget,
  normalizeServerOrigin,
  normalizeNonEmptyId,
  sha256Base64Url,
} = require('./crypto-envelope');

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
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.1.1',
  ]) {
    assert.equal(isLocalOrPrivateHost(allowed), true, `expected local/private: ${allowed}`);
  }
  for (const pub of ['cloud.wisle.ai', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1']) {
    assert.equal(isLocalOrPrivateHost(pub), false, `expected public: ${pub}`);
  }
});

test('encryptPayload and decryptEnvelope round-trip via safeStorage and fail closed without keychain', () => {
  const storage = createFakeSafeStorage();
  assert.equal(resolveSafeStorage(storage), storage);
  assert.equal(resolveSafeStorage(null), null);
  assert.equal(canUseSafeStorage(storage), true);
  assert.equal(canUseSafeStorage(null), false);

  const env = encryptPayload(storage, { secret: 'hello', n: 42 }, DEFAULT_ENVELOPE_SCHEME);
  const dec = decryptEnvelope(storage, env);
  assert.equal(dec.ok, true);
  assert.deepEqual(dec.data, { secret: 'hello', n: 42 });

  assert.throws(() => encryptPayload(null, { a: 1 }), /KEYCHAIN_UNAVAILABLE|unavailable/);
  assert.equal(decryptEnvelope(null, env).ok, false);
  assert.equal(decryptEnvelope(storage, { version: 2, scheme: DEFAULT_ENVELOPE_SCHEME, payload: 'x' }).ok, false);
});

test('normalizeServerOrigin, normalizeNonEmptyId, sha256Base64Url, and file helpers work cleanly', async () => {
  assert.equal(normalizeServerOrigin('https://cloud.wisle.example/path'), 'https://cloud.wisle.example');
  assert.equal(normalizeServerOrigin('http://127.0.0.1:4321/api'), 'http://127.0.0.1:4321');
  assert.throws(() => normalizeServerOrigin('http://cloud.wisle.example'), /HTTPS/);
  assert.throws(() => normalizeServerOrigin('https://user:pass@cloud.wisle.example'), /credentials/);
  assert.equal(normalizeNonEmptyId(' id-1 ', 'id'), 'id-1');
  assert.throws(() => normalizeNonEmptyId('   ', 'id'), /invalid|empty/);
  assert.equal(sha256Base64Url('abc').length > 20, true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject([]), false);
  const err = createCloudError('E_TEST', 'boom');
  assert.equal(errorCodeOf(err), 'E_TEST');
  assert.equal(errorMessageOf(err), 'boom');

  await withOwnedTempDir('wisle-crypto-env-', (dir) => {
    const file = path.join(dir, 'sample.txt');
    assert.equal(statFileFingerprintSync(file).status, 'missing');
    assert.equal(readFileNoFollowSync(file).status, 'missing');
    assertRegularWriteTarget(file);
    atomicWriteFileSync(file, '\uFEFFhello', { mode: 0o600 });
    assert.equal(statFileFingerprintSync(file).status, 'file');
    const read = readFileNoFollowSync(file);
    assert.equal(read.status, 'ok');
    assert.equal(read.text, 'hello');
    assert.equal(fs.existsSync(file), true);
  });
});
