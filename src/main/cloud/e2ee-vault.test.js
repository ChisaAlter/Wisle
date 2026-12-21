'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const {
  DEFAULT_SCRYPT_PARAMS,
  VAULT_SEAL_FILENAME,
  buildVaultAad,
  generateRecoveryKey,
  parseRecoveryKey,
  encryptVaultRecord,
  decryptVaultRecord,
  wrapVaultKeyWithPassphrase,
  unwrapVaultKeyWithPassphrase,
  wrapVaultKeyWithRecoveryKey,
  unwrapVaultKeyWithRecoveryKey,
  generateDeviceHandoffKeyPair,
  wrapVaultKeyForDevice,
  unwrapVaultKeyFromDevice,
  createE2eeVault,
} = require('./e2ee-vault');

function createFakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (/** @type {string} */ s) => Buffer.from(`dpapi:${s}`, 'utf8'),
    decryptString: (/** @type {Buffer} */ buf) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('dpapi:')) throw new Error('Bad seal ciphertext');
      return text.slice('dpapi:'.length);
    },
  };
}

test('E2EE record encryption binds AAD to [serverOrigin, userId, domain, recordId, keyId] and rejects tampering', () => {
  const vaultKey = crypto.randomBytes(32);
  const ctx = {
    serverOrigin: 'https://wisle.net',
    userId: 'usr_alice',
    domain: 'credentials',
    recordId: 'cred_openai_1',
    keyId: 'vk_01',
  };
  const secret = { provider: 'openai', apiKey: 'sk-test-1234567890', env: { MY_TOKEN: 'secret-val' } };
  const envelope = encryptVaultRecord(vaultKey, secret, ctx);

  assert.equal(envelope.alg, 'AES-256-GCM');
  assert.equal(envelope.kdf, 'HKDF-SHA256');
  assert.ok(!JSON.stringify(envelope).includes('sk-test-1234567890'));
  assert.deepEqual(decryptVaultRecord(vaultKey, envelope, ctx), secret);

  // Verify buildVaultAad canonical tuple
  const aad = JSON.parse(buildVaultAad(ctx).toString('utf8'));
  assert.deepEqual(aad, ['wisle-e2ee-vault-v1', 'https://wisle.net', 'usr_alice', 'credentials', 'cred_openai_1', 'vk_01']);

  // Tamper serverOrigin or userId -> GCM auth fails
  assert.throws(
    () => decryptVaultRecord(vaultKey, envelope, { ...ctx, serverOrigin: 'https://evil.example' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );
  assert.throws(
    () => decryptVaultRecord(vaultKey, envelope, { ...ctx, userId: 'usr_bob' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );
  // Swap domain / recordId / keyId -> metadata or AAD mismatch
  assert.throws(
    () => decryptVaultRecord(vaultKey, envelope, { ...ctx, domain: 'mcp' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_AAD_MISMATCH',
  );
  assert.throws(
    () => decryptVaultRecord(vaultKey, { ...envelope, domain: 'mcp' }, { ...ctx, domain: 'mcp' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );
  assert.throws(
    () => decryptVaultRecord(vaultKey, { ...envelope, recordId: 'cred_other' }, { ...ctx, recordId: 'cred_other' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );
  assert.throws(
    () => decryptVaultRecord(vaultKey, { ...envelope, keyId: 'vk_02' }, { ...ctx, keyId: 'vk_02' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );

  // Flip a byte in ciphertext -> fails authentication
  const rawCt = Buffer.from(envelope.ciphertext, 'base64');
  rawCt[0] ^= 0xff;
  assert.throws(
    () => decryptVaultRecord(vaultKey, { ...envelope, ciphertext: rawCt.toString('base64') }, ctx),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );
});

test('Passphrase wrapping (scrypt + HKDF + AES-GCM) and Recovery Key checksum & unwrap work end-to-end', () => {
  assert.ok(DEFAULT_SCRYPT_PARAMS.N >= 32768);
  const vaultKey = crypto.randomBytes(32);
  const ctx = { serverOrigin: 'https://wisle.net', userId: 'usr_alice', keyId: 'vk_main' };

  const wrappedPass = wrapVaultKeyWithPassphrase(vaultKey, 'correct-horse-battery-staple', ctx);
  assert.equal(wrappedPass.kdf, 'scrypt-hkdf-sha256');
  assert.equal(wrappedPass.scrypt.N, 32768);

  const unwrappedPass = unwrapVaultKeyWithPassphrase(wrappedPass, 'correct-horse-battery-staple', ctx);
  assert.equal(unwrappedPass.keyId, 'vk_main');
  assert.deepEqual(unwrappedPass.vaultKey, vaultKey);

  // Wrong passphrase fails closed
  assert.throws(
    () => unwrapVaultKeyWithPassphrase(wrappedPass, 'wrong-passphrase-1234', ctx),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );

  // Weak scrypt params rejected
  assert.throws(
    () => wrapVaultKeyWithPassphrase(vaultKey, 'correct-horse-battery-staple', { ...ctx, scryptParams: { N: 1024, r: 8, p: 1 } }),
    (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
  );

  // Recovery Key checksum + wrap/unwrap
  const { recoveryKey, rawKey } = generateRecoveryKey();
  assert.ok(recoveryKey.startsWith('WRK1-'));
  assert.deepEqual(parseRecoveryKey(recoveryKey.toLowerCase()), rawKey);

  // Corrupted Recovery Key char caught by checksum
  const lastChar = recoveryKey.slice(-1);
  const badKey = recoveryKey.slice(0, -1) + (lastChar === '0' ? '1' : '0');
  assert.throws(
    () => parseRecoveryKey(badKey),
    (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
  );

  const wrappedRk = wrapVaultKeyWithRecoveryKey(vaultKey, recoveryKey, ctx);
  const unwrappedRk = unwrapVaultKeyWithRecoveryKey(wrappedRk, recoveryKey, ctx);
  assert.deepEqual(unwrappedRk.vaultKey, vaultKey);
});

test('X25519 ECDH device-to-device Vault Key wrapping & unwrapping enforces recipient key and AAD', () => {
  const vaultKey = crypto.randomBytes(32);
  const ctx = { serverOrigin: 'https://wisle.net', userId: 'usr_alice', keyId: 'vk_ecdh' };
  const devB = generateDeviceHandoffKeyPair();
  const devC = generateDeviceHandoffKeyPair();

  const handoff = wrapVaultKeyForDevice(vaultKey, devB.publicKeySpkiBase64, ctx);
  assert.equal(handoff.alg, 'X25519-HKDF-AES-256-GCM');

  const restored = unwrapVaultKeyFromDevice(handoff, devB.privateKeyPkcs8Base64, ctx);
  assert.equal(restored.keyId, 'vk_ecdh');
  assert.deepEqual(restored.vaultKey, vaultKey);

  // Wrong device private key cannot unwrap
  assert.throws(
    () => unwrapVaultKeyFromDevice(handoff, devC.privateKeyPkcs8Base64, ctx),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );

  // Cross-account AAD mismatch cannot unwrap
  assert.throws(
    () => unwrapVaultKeyFromDevice(handoff, devB.privateKeyPkcs8Base64, { ...ctx, userId: 'usr_eve' }),
    (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
  );
});

test('createE2eeVault seals into dpapi-safeStorage-v1 for silent restart, degrades strictly to RAM-only without safeStorage, and wipes on account switch / sign-out', async () => {
  await withOwnedTempDir('wisle-e2ee-vault-', async (tmpDir) => {
    /** @type {{ serverOrigin: string, userId: string } | null} */
    let currentSession = { serverOrigin: 'https://wisle.net', userId: 'usr_alice' };
    const safeStorage = createFakeSafeStorage(true);

    const vault1 = createE2eeVault({
      userDataDir: tmpDir,
      safeStorage,
      getSession: () => currentSession,
      scryptParams: { N: 16384, r: 8, p: 1 },
    });

    const init = vault1.initializeWithPassphrase({ passphrase: 'strong-passphrase-abc' });
    assert.equal(init.status.unlocked, true);
    assert.equal(init.status.persistedInKeychain, true);

    const sealPath = path.join(tmpDir, VAULT_SEAL_FILENAME);
    assert.equal(fs.existsSync(sealPath), true);
    const sealText = fs.readFileSync(sealPath, 'utf8');
    assert.ok(sealText.includes('dpapi-safeStorage-v1'));

    const enc = vault1.encryptRecord('credentials', 'cred_1', { apiKey: 'sk-byok-secret' });

    // Simulate desktop restart: new instance restores Vault Key silently without re-prompting passphrase
    const vault2 = createE2eeVault({
      userDataDir: tmpDir,
      safeStorage,
      getSession: () => currentSession,
      scryptParams: { N: 16384, r: 8, p: 1 },
    });
    assert.equal(vault2.getStatus().unlocked, false);
    assert.equal(vault2.tryRestoreFromKeychain(), true);
    assert.equal(vault2.getStatus().unlocked, true);
    assert.deepEqual(vault2.decryptRecord('credentials', 'cred_1', enc), { apiKey: 'sk-byok-secret' });

    // Device-to-device handoff to a second device (different userDataDir, no safeStorage -> strictly RAM-only!)
    const devBDir = path.join(tmpDir, 'dev-b');
    fs.mkdirSync(devBDir, { recursive: true });
    const devBKeys = generateDeviceHandoffKeyPair();
    const handoffEnv = vault2.exportForDevice(devBKeys.publicKeySpkiBase64);

    const vaultDevB = createE2eeVault({
      userDataDir: devBDir,
      safeStorage: null, // unavailable keychain -> strictly RAM-only
      getSession: () => currentSession,
      scryptParams: { N: 16384, r: 8, p: 1 },
    });
    const devBStatus = vaultDevB.unlockFromDeviceHandoff(handoffEnv, devBKeys.privateKeyPkcs8Base64);
    assert.equal(devBStatus.unlocked, true);
    assert.equal(devBStatus.persistedInKeychain, false);
    assert.equal(fs.existsSync(path.join(devBDir, VAULT_SEAL_FILENAME)), false, 'must NEVER write plaintext when safeStorage is unavailable');
    assert.deepEqual(vaultDevB.decryptRecord('credentials', 'cred_1', enc), { apiKey: 'sk-byok-secret' });

    // Recovery Key unlock also works on fresh vault
    const vaultRecovery = createE2eeVault({
      userDataDir: devBDir,
      safeStorage: null,
      getSession: () => currentSession,
    });
    vaultRecovery.unlockWithRecoveryKey(init.recoveryWrap, init.recoveryKey);
    assert.deepEqual(vaultRecovery.decryptRecord('credentials', 'cred_1', enc), { apiKey: 'sk-byok-secret' });

    // Switching account immediately wipes RAM key and seal file
    currentSession = { serverOrigin: 'https://wisle.net', userId: 'usr_bob' };
    assert.equal(vault2.getStatus().unlocked, false);
    assert.equal(fs.existsSync(sealPath), false, 'seal file must be removed on account switch');
    assert.throws(
      () => vault2.decryptRecord('credentials', 'cred_1', enc),
      (/** @type {any} */ err) => err?.code === 'E2EE_VAULT_LOCKED',
    );

    // Re-unlock with passphrase as Alice then sign out -> immediate wipe
    currentSession = { serverOrigin: 'https://wisle.net', userId: 'usr_alice' };
    vault2.unlockWithPassphrase(init.passphraseWrap, 'strong-passphrase-abc');
    assert.equal(vault2.getStatus().unlocked, true);
    assert.equal(fs.existsSync(sealPath), true);
    currentSession = null;
    vault2.reconcileSession();
    assert.equal(vault2.getStatus().unlocked, false);
    assert.equal(fs.existsSync(sealPath), false, 'seal file must be removed on sign-out');
  });
});

test('BUG-E2EE-NO-HIGH-LEVEL-ROTATE-PASSPHRASE regression: rotatePassphrase verifies current credential, rotates wrap, and preserves decryptability of old and new records', async () => {
  await withOwnedTempDir('wisle-e2ee-rotate-', async (tmpDir) => {
    const dirA = path.join(tmpDir, 'dev-a');
    const dirB = path.join(tmpDir, 'dev-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_alice' };
    const fastScrypt = { N: 16384, r: 8, p: 1 };

    const vaultA = createE2eeVault({
      userDataDir: dirA,
      safeStorage: createFakeSafeStorage(true),
      getSession: () => session,
      scryptParams: fastScrypt,
    });
    const vaultB = createE2eeVault({
      userDataDir: dirB,
      safeStorage: null,
      getSession: () => session,
      scryptParams: fastScrypt,
    });

    const init = vaultA.initializeWithPassphrase({ passphrase: 'initial-passphrase-2026' });
    const oldPayload = { apiKey: 'sk-before-rotation' };
    const oldEnv = vaultA.encryptRecord('credentials', 'cred_old', oldPayload);

    // Wrong current passphrase fails closed
    assert.throws(
      () => vaultA.rotatePassphrase('wrong-current-pass', 'rotated-passphrase-2026'),
      (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
    );
    // Short new passphrase rejected
    assert.throws(
      () => vaultA.rotatePassphrase('initial-passphrase-2026', 'short'),
      (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
    );

    // 1) 2-arg string form verifies active current passphrase and emits fresh wrap preserving keyId
    const rot1 = vaultA.rotatePassphrase('initial-passphrase-2026', 'rotated-passphrase-2026');
    assert.equal(rot1.keyId, init.keyId);
    assert.equal(rot1.status.unlocked, true);

    assert.throws(
      () => vaultB.unlockWithPassphrase(rot1.passphraseWrap, 'initial-passphrase-2026'),
      (/** @type {any} */ err) => err?.code === 'E2EE_DECRYPT_FAILED',
    );
    vaultB.unlockWithPassphrase(rot1.passphraseWrap, 'rotated-passphrase-2026');
    assert.deepEqual(vaultB.decryptRecord('credentials', 'cred_old', oldEnv), oldPayload);

    const newPayload = { apiKey: 'sk-after-rotation' };
    const newEnv = vaultB.encryptRecord('credentials', 'cred_new', newPayload);
    assert.deepEqual(vaultA.decryptRecord('credentials', 'cred_new', newEnv), newPayload);

    // 2) Locked vault can rotate via wrapped credential object ({ recoveryWrap, recoveryKey })
    vaultB.wipe();
    assert.throws(
      () => vaultB.rotatePassphrase('another-strong-passphrase'),
      (/** @type {any} */ err) => err?.code === 'E2EE_VAULT_LOCKED',
    );
    const rot2 = vaultB.rotatePassphrase({ recoveryWrap: init.recoveryWrap, recoveryKey: init.recoveryKey }, 'recovery-rotated-pass-2026');
    assert.equal(rot2.keyId, init.keyId);
    assert.equal(rot2.status.unlocked, true);

    // 3) Unlocked 1-arg form rotates active vault key directly
    const rot3 = vaultB.rotatePassphrase('single-arg-rotated-2026');
    assert.equal(rot3.keyId, init.keyId);
    vaultA.wipe();
    vaultA.unlockWithPassphrase(rot3.passphraseWrap, 'single-arg-rotated-2026');
    assert.deepEqual(vaultA.decryptRecord('credentials', 'cred_old', oldEnv), oldPayload);
    assert.deepEqual(vaultA.decryptRecord('credentials', 'cred_new', newEnv), newPayload);
  });
});
