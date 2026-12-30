'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  TARGET_KINDS,
  TRUST_TIERS,
  COMPUTE_BILLING,
  MODEL_BILLING,
  ENTITY_KINDS,
  PLACEMENT_STATES,
  deriveCloudEndpointId,
  deriveCloudNodeId,
  computeTargetKey,
  computeClientSessionKey,
  computeSecurityPartitionKey,
  createDefaultCapabilities,
  createLocalCapabilities,
  validateSecurityPartition,
  validateTargetRef,
  validatePlacementRecord,
  validateHandoffCert,
  validateV1AuthorityReceipt,
  validateCapabilities,
  isV1ActivationReady,
} = require('../../../shared/env-contract/target-ref');
const { deriveTrustTier, classifyBilling, evaluateRpcPolicy, transferHoldMilliCredits } = require('./target-policy');
const { createKeychainVault, deriveDeviceIdFromPublicKey, zeroizeBuffer } = require('./keychain-vault');
const {
  classifyIpAddress,
  assertAllowedIp,
  pinnedFetch,
  sanitizeSubprocessEnv,
  resolveProxyUrl,
  createScopedAgentPool,
} = require('./ssrf-guard');
const { isBypassedByNoProxy } = require('./proxy-agent');
const {
  shannonEntropy,
  checkSecretFilePath,
  createStreamScanner,
  scanWorkspaceEntries,
  scanGitBlobs,
  redactSessionJsonlForExport,
} = require('./secret-scanner');
const {
  signDsseManifest,
  verifyDsseManifest,
  chunkStreamSha256,
  generateX25519KeyPair,
  sealE2eeEnvelope,
  openE2eeEnvelope,
  validateArchiveEntryPath,
  safeExtractEntries,
} = require('./transfer-crypto');

/**
 * Deterministic in-memory mock safeStorage encrypting with AES-256-GCM keyed per instance.
 * @param {{ available?: boolean, linuxBackend?: string }} [opts]
 */
function createMockSafeStorage(opts = {}) {
  const key = crypto.randomBytes(32);
  const available = opts.available !== false;
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => opts.linuxBackend || 'gnome_libsecret',
    encryptString: (/** @type {string} */ plain) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, ct]);
    },
    decryptString: (/** @type {Buffer} */ blob) => {
      const iv = blob.subarray(0, 12);
      const tag = blob.subarray(12, 28);
      const ct = blob.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    },
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('env-contract/target-ref', () => {
  it('derives stable TargetKey, zero-collision ClientSessionKey, and validates contracts', () => {
    const spaceId = 'space-alpha';
    const endpointId = deriveCloudEndpointId(spaceId);
    assert.equal(endpointId, 'cloud-sandbox:space-alpha');
    const nodeId = deriveCloudNodeId('https://CLOUD.wisle.ai/', spaceId);
    assert.ok(nodeId.startsWith('cloud:'));

    const targetKeyA = computeTargetKey({ connectionId: 'conn-1', spaceId, endpointId });
    const targetKeyB = computeTargetKey({ connectionId: 'conn-2', spaceId, endpointId });
    assert.notEqual(targetKeyA, targetKeyB);

    // Same nativeSessionId across two targets produces distinct ClientSessionKeys
    const cskA = computeClientSessionKey(targetKeyA, 'sess-42');
    const cskB = computeClientSessionKey(targetKeyB, 'sess-42');
    assert.notEqual(cskA, cskB);
    assert.match(cskA, /^[0-9a-f]{64}$/);

    // SecurityPartition allows tenantId: null for v1, rejects empty string
    assert.equal(validateSecurityPartition({ origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: null }).ok, true);
    assert.equal(validateSecurityPartition({ origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: '' }).ok, false);

    const refRes = validateTargetRef({
      connectionId: 'conn-1',
      kind: TARGET_KINDS.PRIMARY_CLOUD,
      providerId: 'wisle-cloud',
      endpointId,
      nodeId,
      spaceId,
      partition: { origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: null },
      trustTier: TRUST_TIERS.T1_MANAGED_CLOUD,
      computeBilling: COMPUTE_BILLING.METERED_OFFICIAL,
      modelBilling: MODEL_BILLING.BYOK_UNMETERED,
      displayName: 'Wisle Cloud',
    });
    assert.equal(refRes.ok, true);

    const rootDigest = 'a'.repeat(64);
    assert.equal(validatePlacementRecord({
      entityId: 'bot-yuyu',
      entityKind: ENTITY_KINDS.BOT,
      state: PLACEMENT_STATES.ACTIVE,
      localGen: 1,
      serverEpoch: 0,
      ownerNodeId: nodeId,
      targetKey: targetKeyA,
      opId: null,
      updatedAtMs: Date.now(),
    }).ok, true);

    assert.equal(validateHandoffCert({
      entityId: 'bot-yuyu',
      entityKind: ENTITY_KINDS.BOT,
      opId: 'op-1',
      fromGen: 1,
      toGen: 2,
      srcNodeId: 'dev_abc',
      dstNodeId: nodeId,
      rootDigest,
      prevCertHash: null,
      issuedAtMs: Date.now(),
      signature: 'sig-base64',
    }).ok, true);
    // Non-monotonic toGen <= fromGen rejected
    assert.equal(validateHandoffCert({
      entityId: 'bot-yuyu',
      entityKind: ENTITY_KINDS.BOT,
      opId: 'op-1',
      fromGen: 2,
      toGen: 2,
      srcNodeId: 'dev_abc',
      dstNodeId: nodeId,
      rootDigest,
      prevCertHash: null,
      issuedAtMs: Date.now(),
      signature: 'sig-base64',
    }).ok, false);

    assert.equal(validateV1AuthorityReceipt({
      kind: 'v1-tls-authority',
      origin: 'https://cloud.wisle.ai',
      spaceId,
      opId: 'op-1',
      terminalState: 'COMMITTED',
      serverEpoch: 3,
      rootDigest,
      receivedAtMs: Date.now(),
    }).ok, true);

    assert.equal(validateCapabilities(createDefaultCapabilities()).ok, true);
    assert.equal(validateCapabilities(createLocalCapabilities()).ok, true);

    // v1 activation readiness checks (master-plan §2.3-B)
    assert.equal(isV1ActivationReady({ status: 'activated', botStateStatus: 'pending' }, 'local-to-cloud', 'bot', false), false);
    assert.equal(isV1ActivationReady({ status: 'activated', botStateStatus: 'activated' }, 'local-to-cloud', 'bot', false), true);
    assert.equal(isV1ActivationReady({ status: 'not-required' }, 'cloud-to-local', 'bot', true), true);
    assert.equal(isV1ActivationReady({ status: 'not-required' }, 'cloud-to-local', 'bot', false), false);
  });
});

describe('security/target-policy', () => {
  it('derives TrustTier fail-closed in main process, classifies orthogonal billing, and gates RPCs', () => {
    assert.equal(
      deriveTrustTier({ kind: 'local', origin: 'local' }),
      TRUST_TIERS.T0_LOCAL,
    );
    assert.equal(
      deriveTrustTier({ kind: 'primary-cloud', origin: 'https://cloud.wisle.ai', primaryOrigin: 'https://cloud.wisle.ai' }),
      TRUST_TIERS.T1_MANAGED_CLOUD,
    );
    // Spoofed primary-cloud pointing at attacker origin fails closed to T2
    assert.equal(
      deriveTrustTier({ kind: 'primary-cloud', origin: 'https://evil.example.com', primaryOrigin: 'https://cloud.wisle.ai' }),
      TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
    );
    assert.equal(
      deriveTrustTier({ kind: 'peer-device', origin: 'https://relay.wisle.ai', verifiedOwnerPeer: true }),
      TRUST_TIERS.T1_OWNER_PEER,
    );
    assert.equal(
      deriveTrustTier({ kind: 'peer-device', origin: 'https://relay.wisle.ai', verifiedOwnerPeer: false }),
      TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
    );
    assert.equal(
      deriveTrustTier({ kind: 'other-cloud', origin: 'https://corp.example.com', attestedByo: true }),
      TRUST_TIERS.T1_BYO_ATTESTED,
    );
    assert.equal(
      deriveTrustTier({ kind: 'other-cloud', origin: 'https://selfhosted.example.com' }),
      TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
    );

    // Orthogonal billing matrix
    assert.deepEqual(
      classifyBilling({ kind: 'primary-cloud', modelSource: 'byok' }),
      { computeBilling: 'metered-official', modelBilling: 'byok-unmetered' },
    );
    assert.deepEqual(
      classifyBilling({ kind: 'other-cloud', modelSource: 'byok' }),
      { computeBilling: 'unmetered-user', modelBilling: 'byok-unmetered' },
    );
    assert.deepEqual(
      classifyBilling({ kind: 'primary-cloud', modelSource: 'official-proxy' }),
      { computeBilling: 'metered-official', modelBilling: 'metered-official' },
    );

    const ledger = { creditsLedger: true };
    assert.equal(transferHoldMilliCredits('metered-official', ledger), 1_000);
    assert.equal(transferHoldMilliCredits('metered-official', ledger, 500), 500);
    assert.equal(transferHoldMilliCredits('metered-official', undefined), 0);
    assert.equal(transferHoldMilliCredits('unmetered-user', ledger, 500), 0);

    // RPC Policy gate
    const cuStanding = evaluateRpcPolicy({
      trustTier: TRUST_TIERS.T1_MANAGED_CLOUD,
      method: 'computer-use.click',
      standingGrant: true,
    });
    assert.equal(cuStanding.allowed, false);
    assert.equal(cuStanding.reasonCode, 'COMPUTER_USE_STANDING_GRANT_FORBIDDEN');

    const t2NoConsent = evaluateRpcPolicy({
      trustTier: TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
      method: 'transfer.upload',
      hasExplicitConsent: false,
    });
    assert.equal(t2NoConsent.allowed, false);
    assert.equal(t2NoConsent.reasonCode, 'T2_EXPLICIT_CONSENT_REQUIRED');

    const t2WithConsent = evaluateRpcPolicy({
      trustTier: TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
      method: 'transfer.upload',
      hasExplicitConsent: true,
    });
    assert.equal(t2WithConsent.allowed, true);
    assert.equal(t2WithConsent.requiresSecretScan, true);

    const unknownRpc = evaluateRpcPolicy({
      trustTier: TRUST_TIERS.T1_MANAGED_CLOUD,
      method: 'host.shell.execArbitrary',
    });
    assert.equal(unknownRpc.allowed, false);
  });
});

describe('security/keychain-vault', () => {
  it('does not touch OS credentials for local startup, probes once on cloud use and revokes offline', async () => {
    const { createCloudV2Foundation } = require('../index');
    const userDataDir = makeTempDir('wisle-local-boot-');
    let probes = 0;
    const safeStorage = {
      ...createMockSafeStorage(),
      isEncryptionAvailable() { probes++; return true; },
    };
    const foundation = createCloudV2Foundation({ userDataDir, safeStorage, platform: 'darwin' });
    try {
      await foundation.reconcileOnBoot();
      assert.equal(foundation.accounts.current(), null);
      assert.equal(probes, 0);
      const partition = { origin: 'https://example.invalid', userId: 'one', tenantId: 'personal' };
      const { vault } = foundation;
      vault.setSecret(partition, 'accessToken', 'test');
      assert.equal(vault.getStatus().mode, 'keychain');
      assert.equal(vault.getSecret(partition, 'accessToken'), 'test');
      assert.equal(probes, 1);
      vault.zeroizeMemoryCache();
      const offline = createKeychainVault({ userDataDir, safeStorage: null, platform: 'darwin' });
      assert.ok(fs.existsSync(offline.getSealPath(partition)));
      offline.wipePartition(partition, { reason: 'sign_out' });
      assert.equal(fs.existsSync(offline.getSealPath(partition)), false);
      assert.equal(vault.getSecret(partition, 'accessToken'), null);
    } finally {
      foundation.dispose();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('enforces Tenant A vs B seal isolation, 0600 permissions, symlink rejection, and zeroization/wipe', () => {
    const tmpDir = makeTempDir('wisle-vault-');
    try {
      const mockStorage = createMockSafeStorage();
      const vault = createKeychainVault({ userDataDir: tmpDir, safeStorage: mockStorage, platform: 'darwin' });

      const tenantA = { origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: 'tenant-a' };
      const tenantB = { origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: 'tenant-b' };

      vault.setSecret(tenantA, 'accessToken', 'tok-tenant-a-secret');
      vault.setSecret(tenantB, 'accessToken', 'tok-tenant-b-secret');

      assert.equal(vault.getSecret(tenantA, 'accessToken'), 'tok-tenant-a-secret');
      assert.equal(vault.getSecret(tenantB, 'accessToken'), 'tok-tenant-b-secret');

      const sealPathA = vault.getSealPath(tenantA);
      const sealPathB = vault.getSealPath(tenantB);
      assert.notEqual(sealPathA, sealPathB);
      assert.equal(path.basename(sealPathA), `${computeSecurityPartitionKey(tenantA)}.seal`);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(sealPathA).mode & 0o777, 0o600);
      }

      // Cross-tenant seal substitution attack: copy Tenant A's seal over Tenant B's path -> fail closed!
      const vaultFresh = createKeychainVault({ userDataDir: tmpDir, safeStorage: mockStorage, platform: 'darwin' });
      fs.copyFileSync(sealPathA, sealPathB);
      assert.throws(
        () => vaultFresh.getSecret(tenantB, 'accessToken'),
        { code: 'VAULT_PARTITION_MISMATCH' },
      );

      // Ed25519 device identity format & signature check
      const identity = vault.getOrCreateDeviceIdentity(tenantA);
      assert.match(identity.deviceId, /^dev_[a-z2-7]{26}$/);
      assert.equal(deriveDeviceIdFromPublicKey(identity.publicKeyPem), identity.deviceId);
      const payload = Buffer.from('hello-device-auth', 'utf8');
      const signed = vault.signWithDeviceKey(tenantA, payload);
      assert.equal(crypto.verify(null, payload, crypto.createPublicKey(signed.publicKeyPem), signed.signature), true);

      // Zeroization helper clears buffer bytes
      const sensitive = Buffer.from('super-secret-material', 'utf8');
      zeroizeBuffer(sensitive);
      assert.equal(sensitive.every((b) => b === 0), true);

      // Wipe partition shreds and removes seal on DEVICE_REVOKED
      const wipeRes = vault.wipePartition(tenantA, { reason: 'DEVICE_REVOKED' });
      assert.equal(wipeRes.wiped, true);
      assert.equal(fs.existsSync(sealPathA), false);
      assert.equal(vault.getSecret(tenantA, 'accessToken'), null);

      // Symlink refusal
      const decoy = path.join(tmpDir, 'decoy.txt');
      fs.writeFileSync(decoy, 'decoy');
      fs.symlinkSync(decoy, sealPathA);
      assert.throws(
        () => vault.getSecret(tenantA, 'accessToken'),
        { code: 'VAULT_UNSAFE_SEAL_FILE' },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('degrades fail-closed to strict RAM-only on Linux basic_text backend', () => {
    const tmpDir = makeTempDir('wisle-vault-linux-');
    try {
      const linuxBasic = createMockSafeStorage({ available: true, linuxBackend: 'basic_text' });
      const vault = createKeychainVault({ userDataDir: tmpDir, safeStorage: linuxBasic, platform: 'linux' });
      assert.deepEqual(vault.getStatus().mode, 'ram-only');
      assert.equal(vault.getStatus().reason, 'linux_basic_text');

      const part = { origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: null };
      vault.setSecret(part, 'refreshToken', 'ram-only-refresh');
      assert.equal(vault.getSecret(part, 'refreshToken'), 'ram-only-refresh');

      // Nothing persisted to disk!
      assert.equal(fs.existsSync(vault.getSealPath(part)), false);

      // Zeroizing memory cache clears volatile secret
      vault.zeroizeMemoryCache();
      assert.equal(vault.getSecret(part, 'refreshToken'), null);

      // Unknown Linux backend AND missing backend probe both fail closed to ram-only
      const linuxUnknown = createMockSafeStorage({ available: true, linuxBackend: 'unknown' });
      const vaultUnknown = createKeychainVault({ userDataDir: tmpDir, safeStorage: linuxUnknown, platform: 'linux' });
      assert.equal(vaultUnknown.getStatus().mode, 'ram-only');
      assert.equal(vaultUnknown.getStatus().reason, 'linux_backend_unverified');
      vaultUnknown.setSecret(part, 'k', 'v');
      assert.equal(fs.existsSync(vaultUnknown.getSealPath(part)), false);

      const linuxNoProbe = {
        isEncryptionAvailable: () => true,
        encryptString: linuxBasic.encryptString,
        decryptString: linuxBasic.decryptString,
      };
      const vaultNoProbe = createKeychainVault({ userDataDir: tmpDir, safeStorage: linuxNoProbe, platform: 'linux' });
      assert.equal(vaultNoProbe.getStatus().mode, 'ram-only');
      assert.equal(vaultNoProbe.getStatus().reason, 'linux_backend_unverified');

      // Transient early-boot safeStorage.isEncryptionAvailable() === false must NOT permanently memoize ram-only
      let availableNow = false;
      const bootingStorage = {
        ...createMockSafeStorage(),
        isEncryptionAvailable: () => availableNow,
      };
      const bootingVault = createKeychainVault({ userDataDir: tmpDir, safeStorage: bootingStorage, platform: 'darwin' });
      assert.equal(bootingVault.getStatus().mode, 'ram-only');
      assert.equal(bootingVault.getStatus().reason, 'keychain_unavailable');
      availableNow = true;
      assert.equal(bootingVault.getStatus().mode, 'keychain');
      bootingVault.setSecret(part, 'upgraded', 'persisted-once-ready');
      assert.equal(fs.existsSync(bootingVault.getSealPath(part)), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('security/ssrf-guard', () => {
  it('blocks obfuscated loopback, IPv4-mapped IPv6, unspecified, RFC1918, and IMDS', () => {
    const blockedCases = [
      { ip: '127.0.0.1', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '127.1', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '0x7f000001', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '2130706433', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '0177.0.0.1', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '[::ffff:127.0.0.1]', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '::ffff:7f00:1', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '::1', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '169.254.169.254', code: 'SSRF_IMDS_BLOCKED' },
      { ip: 'fd00:ec2::254', code: 'SSRF_IMDS_BLOCKED' },
      { ip: '[::ffff:169.254.169.254]', code: 'SSRF_IMDS_BLOCKED' },
      { ip: 'fe80::1', code: 'SSRF_IMDS_BLOCKED' },
      { ip: '0.0.0.0', code: 'SSRF_UNSPECIFIED_BLOCKED' },
      { ip: '::', code: 'SSRF_UNSPECIFIED_BLOCKED' },
      { ip: '10.0.0.1', code: 'SSRF_PRIVATE_IP_BLOCKED' },
      { ip: '172.16.5.1', code: 'SSRF_PRIVATE_IP_BLOCKED' },
      { ip: '192.168.1.20', code: 'SSRF_PRIVATE_IP_BLOCKED' },
      { ip: 'fc00::1234', code: 'SSRF_PRIVATE_IP_BLOCKED' },
      { ip: '::ffff:0:127.0.0.1', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '2002:7f00:0001::', code: 'SSRF_LOOPBACK_BLOCKED' },
      { ip: '2002:a9fe:a9fe::', code: 'SSRF_IMDS_BLOCKED' },
      { ip: '64:ff9b:1::1', code: 'SSRF_RESERVED_IP_BLOCKED' },
      { ip: '100::1', code: 'SSRF_RESERVED_IP_BLOCKED' },
    ];
    for (const tc of blockedCases) {
      assert.throws(() => assertAllowedIp(tc.ip), { code: tc.code }, `Expected ${tc.ip} to fail with ${tc.code}`);
    }

    // IPv6 canonicalization matches equivalent forms identically
    assert.equal(
      classifyIpAddress('0:0:0:0:0:0:0:1')?.normalizedIp,
      classifyIpAddress('::1')?.normalizedIp,
    );

    // IMDS remains blocked even when allowLoopbackDev and allowPrivateNetwork are both true!
    assert.throws(
      () => assertAllowedIp('169.254.169.254', { allowLoopbackDev: true, allowPrivateNetwork: true }),
      { code: 'SSRF_IMDS_BLOCKED' },
    );
    assert.throws(
      () => assertAllowedIp('fd00:ec2::254', { allowLoopbackDev: true, allowPrivateNetwork: true }),
      { code: 'SSRF_IMDS_BLOCKED' },
    );

    // Public IP allowed
    assert.equal(classifyIpAddress('93.184.216.34')?.category, 'public');
    assert.equal(assertAllowedIp('93.184.216.34').normalizedIp, '93.184.216.34');

    // RFC 2544 TUN Fake-IP (198.18.0.0/15): allowed ONLY for DNS-resolved HTTPS hostnames,
    // still fail-closed for direct IP literals, cleartext HTTP, or explicit allowTunFakeIp: false
    assert.equal(classifyIpAddress('198.18.2.225')?.category, 'tun_fake_ip');
    assert.throws(() => assertAllowedIp('198.18.2.225'), { code: 'SSRF_RESERVED_IP_BLOCKED' });
    assert.throws(
      () => assertAllowedIp('198.18.2.225', {}, { dnsResolved: false, isHttps: true }),
      { code: 'SSRF_RESERVED_IP_BLOCKED' },
    );
    assert.throws(
      () => assertAllowedIp('198.18.2.225', {}, { dnsResolved: true, isHttps: false }),
      { code: 'SSRF_RESERVED_IP_BLOCKED' },
    );
    assert.throws(
      () => assertAllowedIp('198.18.2.225', { allowTunFakeIp: false }, { dnsResolved: true, isHttps: true }),
      { code: 'SSRF_RESERVED_IP_BLOCKED' },
    );
    assert.equal(
      assertAllowedIp('198.18.2.225', {}, { dnsResolved: true, isHttps: true }).normalizedIp,
      '198.18.2.225',
    );
    // Narrow IPv6 TUN Fake-IP (fdfe:dcba:9876::/64) allowed ONLY for DNS-resolved HTTPS,
    // while arbitrary fc00::/7 / fd00::/8 private ULA hosts stay strictly blocked.
    assert.equal(classifyIpAddress('fdfe:dcba:9876::1')?.category, 'tun_fake_ip');
    assert.throws(() => assertAllowedIp('fdfe:dcba:9876::1'), { code: 'SSRF_RESERVED_IP_BLOCKED' });
    assert.equal(
      assertAllowedIp('fdfe:dcba:9876::1', {}, { dnsResolved: true, isHttps: true }).category,
      'tun_fake_ip',
    );
    assert.throws(
      () => assertAllowedIp('fd00::1234', {}, { dnsResolved: true, isHttps: true }),
      { code: 'SSRF_PRIVATE_IP_BLOCKED' },
    );
    assert.throws(
      () => assertAllowedIp('fc00::1234', {}, { dnsResolved: true, isHttps: true }),
      { code: 'SSRF_PRIVATE_IP_BLOCKED' },
    );

    // Env sanitization strips tokens/secrets
    const sanitized = sanitizeSubprocessEnv({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret',
      WISLE_ACCESS_TOKEN: 'tok',
      SAFE_VAR: 'ok',
    });
    assert.equal(sanitized.PATH, '/usr/bin');
    assert.equal(sanitized.SAFE_VAR, 'ok');
    assert.equal(sanitized.OPENAI_API_KEY, undefined);
    assert.equal(sanitized.WISLE_ACCESS_TOKEN, undefined);
  });

  it('prevents DNS-rebinding TOCTOU via single-lookup IP pinning and blocks 302 redirects', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hostHeader: req.headers.host, ok: true }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

    try {
      // Simulate DNS-rebinding attacker: 1st lookup returns 127.0.0.1 (dev-allowed), 2nd would return IMDS!
      let lookupCalls = 0;
      const rebindingLookup = async () => {
        lookupCalls += 1;
        if (lookupCalls === 1) return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '169.254.169.254', family: 4 }];
      };

      const okRes = await pinnedFetch(
        `http://rebind.example.test:${addr.port}/ok`,
        { method: 'GET' },
        { policy: { allowLoopbackDev: true }, dnsLookup: rebindingLookup },
      );
      assert.equal(okRes.status, 200);
      assert.equal(lookupCalls, 1, 'DNS lookup must execute exactly once per pinned request');
      assert.equal(okRes.pinnedIp, '127.0.0.1');
      assert.equal(/** @type {any} */ (okRes.json()).hostHeader, `rebind.example.test:${addr.port}`);

      // Mixed DNS answer [allowed, IMDS] fails closed
      await assert.rejects(
        () => pinnedFetch(
          `http://mixed.example.test:${addr.port}/ok`,
          { method: 'GET' },
          {
            policy: { allowLoopbackDev: true },
            dnsLookup: async () => [
              { address: '127.0.0.1', family: 4 },
              { address: '169.254.169.254', family: 4 },
            ],
          },
        ),
        { code: 'SSRF_IMDS_BLOCKED' },
      );

      // 302 redirect is strictly rejected
      await assert.rejects(
        () => pinnedFetch(
          `http://127.0.0.1:${addr.port}/redirect`,
          { method: 'GET' },
          { policy: { allowLoopbackDev: true } },
        ),
        { code: 'SSRF_REDIRECT_BLOCKED' },
      );

      // Obfuscated loopback URL rejected without opt-in
      await assert.rejects(
        () => pinnedFetch(`http://127.1:${addr.port}/ok`, { method: 'GET' }, { policy: { allowHttp: true } }),
        { code: 'SSRF_LOOPBACK_BLOCKED' },
      );

      // Cleartext http: to public IP rejected even when allowLoopbackDev is enabled
      await assert.rejects(
        () => pinnedFetch('http://93.184.216.34/secret', { method: 'GET' }, { policy: { allowLoopbackDev: true } }),
        { code: 'SSRF_INSECURE_HTTP_BLOCKED' },
      );

      // Trailing-dot localhost. blocked without allowLoopbackDev
      await assert.rejects(
        () => pinnedFetch(`http://localhost.:${addr.port}/ok`, { method: 'GET' }, { policy: { allowHttp: true } }),
        { code: 'SSRF_LOOPBACK_BLOCKED' },
      );

      // allowedLoopbackOrigins enforced AFTER DNS lookup (cannot bypass via hostname resolving to 127.0.0.1)
      await assert.rejects(
        () => pinnedFetch(
          `http://rebind.example.test:${addr.port}/ok`,
          { method: 'GET' },
          {
            policy: { allowLoopbackDev: true, allowedLoopbackOrigins: ['http://127.0.0.1:9999'] },
            dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
          },
        ),
        { code: 'SSRF_LOOPBACK_ORIGIN_DENIED' },
      );
      await assert.rejects(
        () => pinnedFetch(
          `http://localhost:${addr.port}/ok`,
          { method: 'GET' },
          {
            policy: { allowLoopbackDev: true, allowedLoopbackOrigins: ['http://127.0.0.1:9999'] },
            dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
          },
        ),
        { code: 'SSRF_LOOPBACK_ORIGIN_DENIED' },
      );

      // Happy Eyeballs fallback: single DNS lookup returns IPv6 + IPv4; IPv6 fails on closed port, falls back to IPv4
      const probeSocketServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"fallback":true}');
      });
      await new Promise((r) => probeSocketServer.listen(0, '127.0.0.1', r));
      const fallbackPort = /** @type {import('node:net').AddressInfo} */ (probeSocketServer.address()).port;
      try {
        let heLookups = 0;
        const heRes = await pinnedFetch(
          `http://dualstack.example.test:${fallbackPort}/ok`,
          { method: 'GET' },
          {
            policy: { allowLoopbackDev: true, allowHttp: true },
            dnsLookup: async () => {
              heLookups += 1;
              return [
                { address: '::1', family: 6 },
                { address: '127.0.0.1', family: 4 },
              ];
            },
          },
        );
        assert.equal(heLookups, 1, 'Happy Eyeballs fallback must perform strictly one DNS lookup');
        assert.equal(heRes.status, 200);
        assert.equal(heRes.pinnedIp, '127.0.0.1');
      } finally {
        await new Promise((r) => probeSocketServer.close(r));
      }

      // P0 #1: Dual-stack POST must NOT cap exchange timeout at connectTimeoutMs or replay post-connect!
      let v6Mode = 'slow';
      let v6Hits = 0;
      let v4Hits = 0;
      const v6Server = http.createServer((_req, res) => {
        v6Hits += 1;
        if (v6Mode === 'reset') {
          res.socket?.destroy();
          return;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"via":"ipv6"}');
          }
        }, 420);
      });
      let v6Bound = false;
      try {
        await new Promise((resolve, reject) => {
          v6Server.once('error', reject);
          v6Server.listen(0, '::1', () => {
            v6Server.off('error', reject);
            resolve(undefined);
          });
        });
        v6Bound = true;
      } catch {
        v6Bound = false;
      }
      if (v6Bound) {
        const dualPort = /** @type {import('node:net').AddressInfo} */ (v6Server.address()).port;
        const v4Server = http.createServer((_req, res) => {
          v4Hits += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"via":"ipv4"}');
        });
        await new Promise((r) => v4Server.listen(dualPort, '127.0.0.1', r));
        try {
          const dualLookup = async () => [
            { address: '::1', family: 6 },
            { address: '127.0.0.1', family: 4 },
          ];
          // Slow POST (> connectTimeoutMs=400ms for timeoutMs=800ms) completes on IPv6 without replaying to IPv4
          const slowPostRes = await pinnedFetch(
            `http://dualpost.example.test:${dualPort}/oauth/token`,
            { method: 'POST', body: '{"grantType":"refresh_token"}' },
            { policy: { allowLoopbackDev: true, allowHttp: true }, dnsLookup: dualLookup, timeoutMs: 800 },
          );
          assert.equal(slowPostRes.status, 200);
          assert.equal(slowPostRes.pinnedIp, '0:0:0:0:0:0:0:1');
          assert.equal(v6Hits, 1);
          assert.equal(v4Hits, 0, 'slow post-connect POST must NEVER replay to IPv4');

          // Post-connect TCP reset fails closed without replaying POST onto IPv4
          v6Mode = 'reset';
          await assert.rejects(() => pinnedFetch(
            `http://dualpost.example.test:${dualPort}/oauth/token`,
            { method: 'POST', body: '{"grantType":"refresh_token"}' },
            { policy: { allowLoopbackDev: true, allowHttp: true }, dnsLookup: dualLookup, timeoutMs: 800 },
          ));
          assert.equal(v6Hits, 2);
          assert.equal(v4Hits, 0, 'post-connect reset POST must NEVER replay to IPv4');
        } finally {
          await new Promise((r) => v4Server.close(r));
          await new Promise((r) => v6Server.close(r));
        }
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('security/secret-scanner', () => {
  it('blocks sensitive paths (.ENV/.env.) while allowing .env.example, catches split-chunk secrets & Git blobs, and redacts export copies non-destructively', () => {
    assert.equal(checkSecretFilePath('.ENV').blocked, true);
    assert.equal(checkSecretFilePath('.env.').blocked, true);
    assert.equal(checkSecretFilePath('.env ').blocked, true);
    assert.equal(checkSecretFilePath('.env.production').blocked, true);
    assert.equal(checkSecretFilePath('nested/.ssh/id_rsa').blocked, true);
    assert.equal(checkSecretFilePath('.env.example').blocked, false);
    assert.equal(checkSecretFilePath('.env.sample').blocked, false);
    assert.equal(checkSecretFilePath('src/index.js').blocked, false);

    // Split secret right across an 8 KiB chunk boundary
    const padding = 'x'.repeat(8185);
    const chunk1 = `${padding}const k = "ghp_1234567890abcdef`;
    const chunk2 = `1234567890abcdef1234";\n`;
    const scanner = createStreamScanner({ filePath: 'app.js' });
    scanner.push(chunk1);
    scanner.push(chunk2);
    const splitRes = scanner.finish();
    assert.equal(splitRes.blocked, true);
    assert.ok(splitRes.findings.some((f) => f.ruleId === 'github-pat'));

    // Multi-chunk PEM state machine
    const pemScan = createStreamScanner({ filePath: 'key.txt' });
    pemScan.push('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA');
    pemScan.push('0123456789abcdef\n-----END RSA PRIVATE KEY-----\n');
    const pemRes = pemScan.finish();
    assert.equal(pemRes.blocked, true);
    assert.ok(pemRes.findings.some((f) => f.layer === 'pem'));

    // High-entropy secret detection (>= 4.5 bits/char) including JSON quoted keys
    const highEntSecret = 'aB9#kL2$mN5!pQ8@rS3%tU6^vW1&xY4*';
    const awsSecretKey = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    assert.ok(shannonEntropy(highEntSecret) >= 4.5);
    const wsRes = scanWorkspaceEntries([
      { path: 'config.js', content: `const api_key = "${highEntSecret}";` },
      { path: 'creds.json', content: JSON.stringify({ api_key: highEntSecret, AWS_SECRET_ACCESS_KEY: awsSecretKey }) },
    ]);
    assert.equal(wsRes.blocked, true);
    assert.ok(wsRes.findings.filter((f) => f.ruleId === 'high-entropy-secret').length >= 3);

    // Git blob scanning blocks WITHOUT mutating the blob buffer
    const blobContent = Buffer.from('export AWS_KEY=AKIAIOSFODNN7EXAMPLE\n', 'utf8');
    const snapshotBefore = Buffer.from(blobContent);
    const gitRes = scanGitBlobs([{ oid: 'deadbeef1234', path: 'deploy.sh', content: blobContent }]);
    assert.equal(gitRes.blocked, true);
    assert.equal(gitRes.reason, 'GIT_BLOB_SECRET_DETECTED');
    assert.equal(blobContent.equals(snapshotBefore), true, 'Git blob must never be mutated');

    // Non-destructive JSONL export copy redaction (JSON keys, escaped quotes, partial PEM, base64 token, framing preserved)
    const b64Aws = Buffer.from('AKIAIOSFODNN7EXAMPLE', 'utf8').toString('base64');
    const originalJsonl = [
      JSON.stringify({ id: 1, text: 'Use AKIAIOSFODNN7EXAMPLE to test' }),
      JSON.stringify({ id: 2, text: 'Token sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456' }),
      JSON.stringify({ id: 3, api_key: highEntSecret, AWS_SECRET_ACCESS_KEY: awsSecretKey }),
      JSON.stringify({ id: 4, text: `const api_key = "${highEntSecret}";` }),
      JSON.stringify({ id: 5, text: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtruncated' }),
      JSON.stringify({ id: 6, text: `encoded=${Buffer.from('ghp_1234567890abcdef1234567890abcdef1234', 'utf8').toString('base64')}` }),
      JSON.stringify({ id: 7, text: `keep-b64-short=${b64Aws}` }),
    ].join('\n');
    const copy = originalJsonl.slice();
    const redacted = redactSessionJsonlForExport(originalJsonl);
    assert.equal(originalJsonl, copy, 'Original JSONL must remain untouched');
    assert.ok(redacted.redactionCount >= 7);
    assert.ok(!redacted.redactedText.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(!redacted.redactedText.includes('sk-ant-api03-'));
    assert.ok(!redacted.redactedText.includes(highEntSecret));
    assert.ok(!redacted.redactedText.includes(awsSecretKey));
    assert.ok(!redacted.redactedText.includes('MIIEowIBAAKCAQEAtruncated'));
    assert.ok(redacted.redactedText.includes('[REDACTED:aws-access-key]'));
    assert.ok(redacted.redactedText.includes('[REDACTED:anthropic-key]'));
    assert.ok(redacted.redactedText.includes('[REDACTED:private-key-partial-pem]'));
    assert.ok(redacted.redactedText.includes('[REDACTED:base64:github-pat]'));
    // Every output line remains valid JSON (JSONL framing intact)
    const parsedLines = redacted.redactedText.split('\n').map((line) => JSON.parse(line));
    assert.equal(parsedLines.length, 7);
  });
});

describe('security/transfer-crypto', () => {
  it('signs/verifies DSSE manifests, chunks streams, seals/opens E2EE envelopes, and blocks malicious archives', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const chunked = await chunkStreamSha256(
      [Buffer.from('hello '), Buffer.from('world! '.repeat(500))],
      { chunkSize: 1024 },
    );
    assert.ok(chunked.chunks.length >= 3);
    assert.match(chunked.rootDigest, /^[0-9a-f]{64}$/);

    const nowMs = 1_750_000_000_000;
    const manifest = {
      version: /** @type {const} */ (1),
      opId: 'op-100',
      srcNodeId: 'dev_src',
      dstNodeId: 'cloud:abc:space-1',
      fencingGeneration: 5,
      expiresAtMs: nowMs + 60_000,
      rootDigest: chunked.rootDigest,
      totalBytes: chunked.totalBytes,
      chunks: chunked.chunks,
    };
    const dsse = signDsseManifest(manifest, { privateKey, keyId: 'dev_src' });
    const verified = verifyDsseManifest(dsse, {
      publicKey,
      expectedDstNodeId: 'cloud:abc:space-1',
      minFencingGeneration: 5,
      expectedRootDigest: chunked.rootDigest,
      nowMs,
    });
    assert.equal(verified.opId, 'op-100');

    // Wrong dstNodeId rejected
    assert.throws(
      () => verifyDsseManifest(dsse, { publicKey, expectedDstNodeId: 'cloud:other:space-2', minFencingGeneration: 5, nowMs }),
      { code: 'DSSE_AUDIENCE_MISMATCH' },
    );
    // Expired rejected
    assert.throws(
      () => verifyDsseManifest(dsse, { publicKey, expectedDstNodeId: 'cloud:abc:space-1', minFencingGeneration: 5, nowMs: nowMs + 120_000 }),
      { code: 'DSSE_EXPIRED' },
    );
    // Stale fencingGeneration rejected
    assert.throws(
      () => verifyDsseManifest(dsse, { publicKey, expectedDstNodeId: 'cloud:abc:space-1', minFencingGeneration: 6, nowMs }),
      { code: 'DSSE_STALE_GENERATION' },
    );
    // Tampered payload rejected
    const tampered = { ...dsse, payload: Buffer.from(JSON.stringify({ ...manifest, rootDigest: '0'.repeat(64) })).toString('base64') };
    assert.throws(
      () => verifyDsseManifest(tampered, { publicKey, expectedDstNodeId: 'cloud:abc:space-1', minFencingGeneration: 5, nowMs }),
      { code: 'DSSE_SIGNATURE_INVALID' },
    );

    // X25519 + AES-256-GCM E2EE envelope
    const recipient = generateX25519KeyPair();
    const aadContext = { opId: 'op-100', dstNodeId: 'cloud:abc:space-1', tenantId: 't-1' };
    const env = sealE2eeEnvelope(Buffer.from('secret-transfer-bundle', 'utf8'), {
      recipientPublicKeyPem: recipient.publicKeyPem,
      aadContext,
    });
    const opened = openE2eeEnvelope(env, {
      recipientPrivateKeyPem: recipient.privateKeyPem,
      expectedAadContext: aadContext,
    });
    assert.equal(opened.toString('utf8'), 'secret-transfer-bundle');

    // Wrong AAD rejected
    assert.throws(
      () => openE2eeEnvelope(env, {
        recipientPrivateKeyPem: recipient.privateKeyPem,
        expectedAadContext: { ...aadContext, tenantId: 't-other' },
      }),
      { code: 'E2EE_AAD_MISMATCH' },
    );
    // Truncated 4-byte and 12-byte GCM authTag rejected (no DEP0182 truncation acceptance!)
    const fullTag = Buffer.from(env.authTag, 'base64');
    assert.throws(
      () => openE2eeEnvelope({ ...env, authTag: fullTag.subarray(0, 4).toString('base64') }, {
        recipientPrivateKeyPem: recipient.privateKeyPem,
        expectedAadContext: aadContext,
      }),
      { code: 'E2EE_INVALID_ENVELOPE' },
    );
    assert.throws(
      () => openE2eeEnvelope({ ...env, authTag: fullTag.subarray(0, 12).toString('base64') }, {
        recipientPrivateKeyPem: recipient.privateKeyPem,
        expectedAadContext: aadContext,
      }),
      { code: 'E2EE_INVALID_ENVELOPE' },
    );
    // Bad IV length rejected
    assert.throws(
      () => openE2eeEnvelope({ ...env, iv: Buffer.alloc(8).toString('base64') }, {
        recipientPrivateKeyPem: recipient.privateKeyPem,
        expectedAadContext: aadContext,
      }),
      { code: 'E2EE_INVALID_ENVELOPE' },
    );
    // Wrong asymmetric key types rejected (Ed25519 passed to E2EE, X25519 passed to DSSE)
    assert.throws(
      () => sealE2eeEnvelope(Buffer.from('x'), {
        recipientPublicKeyPem: /** @type {string} */ (publicKey.export({ type: 'spki', format: 'pem' })),
        aadContext,
      }),
      { code: 'E2EE_INVALID_KEY' },
    );
    assert.throws(
      () => verifyDsseManifest(dsse, {
        publicKey: recipient.publicKeyPem,
        expectedDstNodeId: 'cloud:abc:space-1',
        minFencingGeneration: 5,
        nowMs,
      }),
      { code: 'DSSE_INVALID_KEY' },
    );

    // Path validator adversarial matrix
    assert.throws(() => validateArchiveEntryPath('../escape.txt'), { code: 'ARCHIVE_PATH_TRAVERSAL' });
    assert.throws(() => validateArchiveEntryPath('C:\\Windows\\System32\\cmd.exe'), { code: 'ARCHIVE_UNSAFE_PATH' });
    assert.throws(() => validateArchiveEntryPath('\\\\server\\share\\file'), { code: 'ARCHIVE_UNSAFE_PATH' });
    assert.throws(() => validateArchiveEntryPath('dir/CON.txt'), { code: 'ARCHIVE_RESERVED_NAME' });
    assert.throws(() => validateArchiveEntryPath('dir/NUL'), { code: 'ARCHIVE_RESERVED_NAME' });
    assert.throws(() => validateArchiveEntryPath('bad\0name.txt'), { code: 'ARCHIVE_UNSAFE_PATH' });
    assert.throws(() => validateArchiveEntryPath('bad\nname.txt'), { code: 'ARCHIVE_UNSAFE_PATH' });

    const tmpParent = makeTempDir('wisle-extract-');
    try {
      // Strict allowlist: symlink / hardlink / fifo / device / unknown types / setuid / maxFileBytes / zip-bomb aborts
      for (const badType of ['symlink', 'hardlink', 'fifo', 'character-device', 'symbolic-link', 'pax-header']) {
        await assert.rejects(
          () => safeExtractEntries([{ path: 'bad', type: /** @type {any} */ (badType) }], { destParentDir: tmpParent }),
          { code: 'ARCHIVE_UNSAFE_ENTRY_TYPE' },
        );
      }
      await assert.rejects(
        () => safeExtractEntries([{ path: 'bin/su', type: 'file', mode: 0o4755, content: Buffer.from('x') }], { destParentDir: tmpParent }),
        { code: 'ARCHIVE_UNSAFE_MODE' },
      );
      await assert.rejects(
        () => safeExtractEntries(
          [{ path: 'huge.bin', type: 'file', content: Buffer.alloc(2048, 0x42) }],
          { destParentDir: tmpParent, maxFileBytes: 1024 },
        ),
        { code: 'ARCHIVE_FILE_TOO_LARGE' },
      );
      // Streaming zip-bomb total ceiling abort
      async function* bombStream() {
        for (let i = 0; i < 20; i += 1) {
          yield Buffer.alloc(1024, 0x41);
        }
      }
      await assert.rejects(
        () => safeExtractEntries(
          [{ path: 'bomb.txt', type: 'file', compressedBytes: 50, content: bombStream() }],
          { destParentDir: tmpParent, maxTotalBytes: 4096 },
        ),
        { code: 'ARCHIVE_ZIP_BOMB_DETECTED' },
      );
      // 3D compression ratio guard (> ratioMinBytes and > maxCompressionRatio) AND compressedBytes === 0 loophole closed
      await assert.rejects(
        () => safeExtractEntries(
          [{ path: 'ratio-bomb.txt', type: 'file', compressedBytes: 10, content: Buffer.alloc(2048, 0x41) }],
          { destParentDir: tmpParent, ratioMinBytes: 512, maxCompressionRatio: 50 },
        ),
        { code: 'ARCHIVE_ZIP_BOMB_DETECTED' },
      );
      await assert.rejects(
        () => safeExtractEntries(
          [{ path: 'zero-comp-bomb.txt', type: 'file', compressedBytes: 0, content: Buffer.alloc(2048, 0x41) }],
          { destParentDir: tmpParent, ratioMinBytes: 512, maxCompressionRatio: 50 },
        ),
        { code: 'ARCHIVE_ZIP_BOMB_DETECTED' },
      );
      // Case-colliding duplicate archive entry rejected
      await assert.rejects(
        () => safeExtractEntries(
          [
            { path: 'src/ReadMe.md', type: 'file', content: Buffer.from('a') },
            { path: 'src/readme.md', type: 'file', content: Buffer.from('b') },
          ],
          { destParentDir: tmpParent },
        ),
        { code: 'ARCHIVE_DUPLICATE_ENTRY' },
      );
      // Staging directory cleaned up on every abort!
      assert.deepEqual(fs.readdirSync(tmpParent), []);

      // Valid extraction succeeds cleanly
      const okExtract = await safeExtractEntries(
        [{ path: 'src/hello.txt', type: 'file', content: Buffer.from('safe-content', 'utf8') }],
        { destParentDir: tmpParent },
      );
      assert.equal(okExtract.fileCount, 1);
      assert.equal(fs.readFileSync(path.join(okExtract.extractedDir, 'src/hello.txt'), 'utf8'), 'safe-content');
    } finally {
      fs.rmSync(tmpParent, { recursive: true, force: true });
    }
  });
});

describe('security/proxy-agent', () => {
  it('resolves env/policy proxies, honors NO_PROXY and loopback bypass, tunnels via HTTP CONNECT, and pools keep-alive agents', async () => {
    assert.equal(isBypassedByNoProxy('api.internal.corp', '.internal.corp,localhost'), true);
    assert.equal(isBypassedByNoProxy('cloud.wisle.ai', '.internal.corp,localhost'), false);
    assert.equal(
      resolveProxyUrl(new URL('https://cloud.wisle.ai/api'), {}, { HTTPS_PROXY: 'http://127.0.0.1:7890' })?.href,
      'http://127.0.0.1:7890/',
    );
    assert.equal(
      resolveProxyUrl(new URL('http://127.0.0.1:4000/api'), {}, { HTTP_PROXY: 'http://127.0.0.1:7890' }),
      null,
      'env proxy must not hijack loopback requests',
    );
    assert.equal(
      resolveProxyUrl(new URL('https://cloud.wisle.ai/api'), {}, { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'wisle.ai' }),
      null,
    );

    // Local HTTP target + mock CONNECT proxy server
    const target = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true, host: req.headers.host, url: req.url }));
    });
    /** @type {Array<{ target: string, proxyAuth: string | undefined }>} */
    const connectRequests = [];
    const proxy = http.createServer();
    proxy.on('connect', (req, clientSocket, head) => {
      connectRequests.push({ target: String(req.url), proxyAuth: /** @type {string | undefined} */ (req.headers['proxy-authorization']) });
      const [host, portStr] = String(req.url).split(':');
      const upstream = net.connect(Number(portStr), host === 'proxied.example.test' ? '127.0.0.1' : host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
    });
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const targetPort = /** @type {import('node:net').AddressInfo} */ (target.address()).port;
    const proxyPort = /** @type {import('node:net').AddressInfo} */ (proxy.address()).port;

    try {
      const res = await pinnedFetch(
        `http://proxied.example.test:${targetPort}/hello`,
        { method: 'GET' },
        {
          policy: {
            allowHttp: true,
            proxyUrl: `http://user:pass@127.0.0.1:${proxyPort}`,
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(/** @type {any} */ (res.json()).proxied, true);
      assert.equal(connectRequests.length, 1);
      assert.equal(connectRequests[0].target, `proxied.example.test:${targetPort}`);
      assert.equal(connectRequests[0].proxyAuth, `Basic ${Buffer.from('user:pass').toString('base64')}`);

      // SSRF guard still blocks IMDS/loopback targets even when a proxy is configured!
      await assert.rejects(
        () => pinnedFetch(
          'https://169.254.169.254/latest/meta-data/',
          { method: 'GET' },
          { policy: { proxyUrl: `http://127.0.0.1:${proxyPort}` } },
        ),
        { code: 'SSRF_IMDS_BLOCKED' },
      );

      // Scoped keep-alive pool reuses identical (origin, pinnedIp) agent and destroys cleanly
      const pool = createScopedAgentPool();
      let created = 0;
      const factory = () => {
        created += 1;
        return new http.Agent({ keepAlive: true });
      };
      const a1 = pool.getOrCreate('http://example.test:80|93.184.216.34', factory);
      const a2 = pool.getOrCreate('http://example.test:80|93.184.216.34', factory);
      assert.equal(a1, a2);
      assert.equal(created, 1);
      assert.equal(pool.size(), 1);
      pool.destroyAll();
      assert.equal(pool.size(), 0);

      // P1 #1: allowedLoopbackOrigins MUST be enforced even when explicit policy.proxyUrl is configured
      const beforeConnects = connectRequests.length;
      await assert.rejects(
        () => pinnedFetch(
          `http://127.0.0.1:${targetPort}/secret`,
          { method: 'GET' },
          {
            policy: {
              allowLoopbackDev: true,
              allowedLoopbackOrigins: ['http://127.0.0.1:65500'],
              proxyUrl: `http://127.0.0.1:${proxyPort}`,
            },
          },
        ),
        { code: 'SSRF_LOOPBACK_ORIGIN_DENIED' },
      );
      await assert.rejects(
        () => pinnedFetch(
          `http://localhost:${targetPort}/secret`,
          { method: 'GET' },
          {
            policy: {
              allowLoopbackDev: true,
              allowedLoopbackOrigins: ['http://127.0.0.1:65500'],
              proxyUrl: `http://127.0.0.1:${proxyPort}`,
            },
          },
        ),
        { code: 'SSRF_LOOPBACK_ORIGIN_DENIED' },
      );
      assert.equal(connectRequests.length, beforeConnects, 'denied loopback origin must fail before dialing proxy');
    } finally {
      await new Promise((r) => proxy.close(r));
      await new Promise((r) => target.close(r));
    }
  });

  it('P1 #1: handles proxy 403 CONNECT rejection and premature TCP EOF without hanging or crashing', async () => {
    let mode = 'reject403';
    const rawProxy = net.createServer((socket) => {
      socket.once('data', () => {
        if (mode === 'reject403') {
          socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
        } else if (mode === 'rst') {
          socket.resetAndDestroy?.() ?? socket.destroy();
        } else {
          // Close cleanly before sending \r\n\r\n
          socket.write('HTTP/1.1 200 Connection');
          socket.end();
        }
      });
    });
    await new Promise((r) => rawProxy.listen(0, '127.0.0.1', r));
    const rawPort = /** @type {import('node:net').AddressInfo} */ (rawProxy.address()).port;
    try {
      await assert.rejects(
        () => pinnedFetch(
          'https://example.test:443/api',
          { method: 'GET' },
          { policy: { proxyUrl: `http://127.0.0.1:${rawPort}` }, timeoutMs: 2_000 },
        ),
        (err) => err && err.code === 'PROXY_CONNECT_FAILED' && err.status === 403,
      );

      mode = 'rst';
      await assert.rejects(
        () => pinnedFetch(
          'https://example.test:443/api',
          { method: 'GET' },
          { policy: { proxyUrl: `http://127.0.0.1:${rawPort}` }, timeoutMs: 2_000 },
        ),
        { code: 'PROXY_CONNECT_FAILED' },
      );

      mode = 'eof';
      await assert.rejects(
        () => pinnedFetch(
          'https://example.test:443/api',
          { method: 'GET' },
          { policy: { proxyUrl: `http://127.0.0.1:${rawPort}` }, timeoutMs: 2_000 },
        ),
        { code: 'PROXY_CONNECT_FAILED' },
      );
    } finally {
      await new Promise((r) => rawProxy.close(r));
    }
  });
});
