'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MIGRATION_MARKER_FILENAME,
  decryptLegacyMacosV10,
  migrateMacosKeychainSecrets,
} = require('./macos-keychain-migration');
const { createCloudSessionStore } = require('./cloud/session-store');
const { createCloudDeviceStore } = require('./cloud/device-store');
const { createDeviceTrustManager } = require('./cloud/device-trust');
const { DEFAULT_ENVELOPE_SCHEME, sha256Base64Url } = require('./cloud/crypto-envelope');

const V10_PREFIX = Buffer.from('v10', 'utf8');
const OSCRYPT_SALT = Buffer.from('saltysalt', 'utf8');
const OSCRYPT_IV = Buffer.alloc(16, 0x20);

/**
 * Encrypt plaintext using genuine Chromium macOS OSCrypt v10 format.
 * @param {string} plaintext
 * @param {string} password
 * @returns {Buffer}
 */
function encryptLegacyMacosV10(plaintext, password) {
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), OSCRYPT_SALT, 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, OSCRYPT_IV);
  cipher.setAutoPadding(true);
  return Buffer.concat([V10_PREFIX, cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
}

/**
 * Build a deterministic safeStorage mock backed by Chromium macOS v10 with a given password.
 * @param {string} password
 * @param {{ available?: boolean }} [opts]
 */
function makeV10SafeStorage(password, opts = {}) {
  const available = opts.available !== false;
  return {
    isEncryptionAvailable: () => available,
    encryptString: (/** @type {string} */ text) => encryptLegacyMacosV10(text, password),
    decryptString: (/** @type {Buffer} */ buf) => decryptLegacyMacosV10(buf, password),
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-macos-keychain-mig-'));
}

test('decryptLegacyMacosV10 round-trips Chromium v10 payloads and rejects wrong passwords', () => {
  const secretJson = JSON.stringify({ apiKey: 'sk-test-v10-12345' });
  const cipherBuf = encryptLegacyMacosV10(secretJson, 'legacy-keychain-password');
  assert.equal(decryptLegacyMacosV10(cipherBuf, 'legacy-keychain-password'), secretJson);
  assert.throws(() => decryptLegacyMacosV10(cipherBuf, 'wrong-password'));
  assert.throws(() => decryptLegacyMacosV10(Buffer.from('v11payload', 'utf8'), 'legacy-keychain-password'));
});

test('migrateMacosKeychainSecrets is a no-op on non-macOS platforms', () => {
  const dir = makeTempDir();
  try {
    let keychainCalls = 0;
    const res = migrateMacosKeychainSecrets({
      userDataDir: dir,
      platform: 'win32',
      safeStorage: makeV10SafeStorage('wisle-password'),
      readKeychainPassword: () => {
        keychainCalls += 1;
        return { status: 'not-found' };
      },
    });
    assert.equal(res.status, 'not-applicable');
    assert.equal(keychainCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migrates all 4 legacy stores from Deepseek-Harness-Desktop to Wisle Safe Storage and skips Keychain on subsequent runs', () => {
  const dir = makeTempDir();
  try {
    const legacyPassword = 'legacy-dsh-keychain-secret';
    const currentPassword = 'wisle-new-keychain-secret';
    const legacyStorage = makeV10SafeStorage(legacyPassword);
    const currentStorage = makeV10SafeStorage(currentPassword);

    // 1. Seed credentials.json encrypted under legacy key
    fs.writeFileSync(
      path.join(dir, 'credentials.json'),
      JSON.stringify({
        version: 'safeStorage-v1',
        payload: legacyStorage.encryptString(JSON.stringify({
          apiKey: 'sk-legacy-api-key',
          githubToken: 'ghp-legacy-token',
          baseUrl: 'https://api.deepseek.com',
          remoteToken: '',
          remoteRelayToken: '',
          remoteDevices: [],
        })).toString('base64'),
      }, null, 2),
      'utf8',
    );

    // 2. Seed cloud-session.json encrypted under legacy key
    const legacySessionStore = createCloudSessionStore({ userDataDir: dir, safeStorage: legacyStorage });
    legacySessionStore.save({
      serverOrigin: 'https://cloud.wisle.test',
      serverId: 'srv_1',
      serverMode: 'official',
      userId: 'usr_1',
      email: 'alice@example.com',
      accessToken: 'tok_access_legacy',
      refreshToken: 'tok_refresh_legacy',
    });

    // 3. Seed cloud-devices.json encrypted under legacy key
    const legacyDeviceStore = createCloudDeviceStore({ userDataDir: dir, safeStorage: legacyStorage });
    legacyDeviceStore.savePairing({
      serverOrigin: 'https://cloud.wisle.test',
      spaceId: 'sp_1',
      userId: 'usr_1',
      serverId: 'srv_1',
      deviceId: 'dev_legacy_1',
      deviceSecret: 'devsec_legacy_secret_value',
    });

    // 4. Seed device-trust.json + device-trust.json.seal encrypted under legacy key
    const legacyTrust = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: legacyStorage,
      confirmNative: async () => true,
    });
    legacyTrust.ensureInitialized();

    // Verify all 4 fail under currentStorage before migration
    assert.equal(createCloudSessionStore({ userDataDir: dir, safeStorage: currentStorage }).load().status, 'decrypt-failed');
    assert.equal(createDeviceTrustManager({ userDataDir: dir, safeStorage: currentStorage }).load().lockedToEnforce, true);

    /** @type {Array<{ service: string, account: string }>} */
    const lookedUp = [];
    const result = migrateMacosKeychainSecrets({
      userDataDir: dir,
      platform: 'darwin',
      safeStorage: currentStorage,
      readKeychainPassword: (service, account) => {
        lookedUp.push({ service, account });
        if (service === 'Deepseek-Harness-Desktop Safe Storage') {
          return { status: 'ok', password: legacyPassword };
        }
        return { status: 'not-found' };
      },
    });

    assert.equal(result.status, 'migrated');
    assert.deepEqual(
      result.migratedFiles.slice().sort(),
      ['cloud-devices.json', 'cloud-session.json', 'credentials.json', 'device-trust.json.seal'],
    );
    assert.deepEqual(result.failedFiles, []);
    assert.equal(result.credentialsMigrationFailed, false);
    assert.equal(result.trustSealMigrationFailed, false);
    // Each legacy service was queried at most once (password cached in memory for all 4 stores).
    assert.equal(lookedUp.filter((x) => x.service === 'Deepseek-Harness-Desktop Safe Storage').length, 1);

    // Zero plaintext secrets on disk anywhere in userDataDir
    for (const fileName of fs.readdirSync(dir)) {
      const content = fs.readFileSync(path.join(dir, fileName), 'utf8');
      assert.doesNotMatch(content, /sk-legacy-api-key/, `plaintext leaked in ${fileName}`);
      assert.doesNotMatch(content, /ghp-legacy-token/, `plaintext leaked in ${fileName}`);
      assert.doesNotMatch(content, /tok_access_legacy/, `plaintext leaked in ${fileName}`);
      assert.doesNotMatch(content, /devsec_legacy_secret_value/, `plaintext leaked in ${fileName}`);
      assert.doesNotMatch(content, new RegExp(legacyPassword), `keychain password leaked in ${fileName}`);
    }

    // All 4 stores now decrypt cleanly under currentStorage
    const credEnvelope = JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8'));
    const decryptedCreds = JSON.parse(currentStorage.decryptString(Buffer.from(credEnvelope.payload, 'base64')));
    assert.equal(decryptedCreds.apiKey, 'sk-legacy-api-key');
    assert.equal(decryptedCreds.githubToken, 'ghp-legacy-token');

    const sessionRes = createCloudSessionStore({ userDataDir: dir, safeStorage: currentStorage }).load();
    assert.equal(sessionRes.status, 'ok');
    assert.equal(sessionRes.session?.accessToken, 'tok_access_legacy');

    const deviceState = createCloudDeviceStore({ userDataDir: dir, safeStorage: currentStorage }).getDeviceState({
      serverOrigin: 'https://cloud.wisle.test',
      spaceId: 'sp_1',
      currentUserId: 'usr_1',
      clientVersion: '0.3.17',
    });
    assert.equal(deviceState.state, 'active');
    assert.equal(deviceState.deviceSecret, 'devsec_legacy_secret_value');

    const trustState = createDeviceTrustManager({ userDataDir: dir, safeStorage: currentStorage }).load();
    assert.equal(trustState.sealIntact, true);
    assert.equal(trustState.lockedToEnforce, false);
    assert.equal(trustState.mode, 'enforce');

    // Marker exists and subsequent launch skips legacy Keychain completely
    assert.equal(fs.existsSync(path.join(dir, MIGRATION_MARKER_FILENAME)), true);
    let secondRunLookups = 0;
    const secondRun = migrateMacosKeychainSecrets({
      userDataDir: dir,
      platform: 'darwin',
      safeStorage: currentStorage,
      readKeychainPassword: () => {
        secondRunLookups += 1;
        return { status: 'not-found' };
      },
    });
    assert.equal(secondRun.status, 'already-migrated');
    assert.equal(secondRunLookups, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skips legacy Keychain lookups when all encrypted stores already decrypt under current safeStorage', () => {
  const dir = makeTempDir();
  try {
    const currentStorage = makeV10SafeStorage('wisle-current-key');
    fs.writeFileSync(
      path.join(dir, 'credentials.json'),
      JSON.stringify({
        version: 'safeStorage-v1',
        payload: currentStorage.encryptString(JSON.stringify({ apiKey: 'sk-already-wisle' })).toString('base64'),
      }),
      'utf8',
    );
    let lookups = 0;
    const result = migrateMacosKeychainSecrets({
      userDataDir: dir,
      platform: 'darwin',
      safeStorage: currentStorage,
      readKeychainPassword: () => {
        lookups += 1;
        return { status: 'not-found' };
      },
    });
    assert.equal(result.status, 'not-needed');
    assert.equal(lookups, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handles denied Keychain prompt cleanly without modifying files or writing completion marker', () => {
  const dir = makeTempDir();
  try {
    const legacyStorage = makeV10SafeStorage('whale-isle-key');
    const currentStorage = makeV10SafeStorage('wisle-key');

    const credPath = path.join(dir, 'credentials.json');
    const originalCredBytes = JSON.stringify({
      version: 'safeStorage-v1',
      payload: legacyStorage.encryptString(JSON.stringify({ apiKey: 'sk-whale-isle' })).toString('base64'),
    }, null, 2);
    fs.writeFileSync(credPath, originalCredBytes, 'utf8');

    const legacyTrust = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: legacyStorage,
      confirmNative: async () => true,
    });
    legacyTrust.ensureInitialized();
    const originalSealBytes = fs.readFileSync(path.join(dir, 'device-trust.json.seal'), 'utf8');

    const result = migrateMacosKeychainSecrets({
      userDataDir: dir,
      platform: 'darwin',
      safeStorage: currentStorage,
      readKeychainPassword: (service) => {
        if (service === 'Whale Isle Safe Storage') {
          return { status: 'denied', error: 'User canceled the operation.' };
        }
        return { status: 'not-found' };
      },
    });

    assert.equal(result.status, 'denied');
    assert.deepEqual(result.migratedFiles, []);
    assert.equal(result.credentialsMigrationFailed, true);
    assert.equal(result.trustSealMigrationFailed, true);
    assert.deepEqual(result.deniedServices, ['Whale Isle Safe Storage']);
    assert.equal(fs.existsSync(path.join(dir, MIGRATION_MARKER_FILENAME)), false);
    assert.equal(fs.readFileSync(credPath, 'utf8'), originalCredBytes);
    assert.equal(fs.readFileSync(path.join(dir, 'device-trust.json.seal'), 'utf8'), originalSealBytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses to re-seal a tampered device-trust.json whose digest does not match the legacy seal', () => {
  const dir = makeTempDir();
  try {
    const legacyPassword = 'legacy-whale-password';
    const legacyStorage = makeV10SafeStorage(legacyPassword);
    const currentStorage = makeV10SafeStorage('wisle-current-password');

    const legacyTrust = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: legacyStorage,
      confirmNative: async () => true,
    });
    legacyTrust.ensureInitialized();

    // Tamper with device-trust.json after sealing
    const trustPath = path.join(dir, 'device-trust.json');
    const tampered = JSON.parse(fs.readFileSync(trustPath, 'utf8'));
    tampered.mode = 'off';
    fs.writeFileSync(trustPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');

    // Also verify digest really differs
    const sealEnvelope = JSON.parse(fs.readFileSync(path.join(dir, 'device-trust.json.seal'), 'utf8'));
    assert.equal(sealEnvelope.scheme, DEFAULT_ENVELOPE_SCHEME);
    const decryptedSeal = JSON.parse(legacyStorage.decryptString(Buffer.from(sealEnvelope.payload, 'base64')));
    assert.notEqual(decryptedSeal.digest, sha256Base64Url(fs.readFileSync(trustPath, 'utf8')));

    const result = migrateMacosKeychainSecrets({
      userDataDir: dir,
      platform: 'darwin',
      safeStorage: currentStorage,
      readKeychainPassword: (service) => (
        service === 'Whale Isle Safe Storage'
          ? { status: 'ok', password: legacyPassword }
          : { status: 'not-found' }
      ),
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.trustSealMigrationFailed, true);
    assert.equal(fs.existsSync(path.join(dir, MIGRATION_MARKER_FILENAME)), false);
    // Trust manager must still fail closed!
    const loaded = createDeviceTrustManager({ userDataDir: dir, safeStorage: currentStorage }).load();
    assert.equal(loaded.lockedToEnforce, true);
    assert.equal(loaded.tamperDetected, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
