import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CloudValidationError,
  buildLinkedServerUpdatePayload,
  isLocalOrPrivateHost,
  normalizeLinkedServerItem,
  normalizeNonEmptyText,
  normalizeOidcProviderId,
  normalizeSubscriptionSummary,
  parseLinkedServerSecretReceipt,
  toFiniteMs,
  toNullableMs,
  validateLinkedServerOrigin,
} from './cloud-validation.js';

test('isLocalOrPrivateHost distinguishes loopback/RFC1918/link-local from public hosts', () => {
  for (const host of [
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
    assert.equal(isLocalOrPrivateHost(host), true, `expected local/private: ${host}`);
  }
  for (const host of [
    'example.com',
    '8.8.8.8',
    '172.15.0.1',
    '172.32.0.1',
    '192.169.1.1',
    '0.0.0.0',
    '256.0.0.1',
  ]) {
    assert.equal(isLocalOrPrivateHost(host), false, `expected public: ${host}`);
  }
});

test('validateLinkedServerOrigin enforces canonical rejection order and structured reasons', () => {
  assert.equal(validateLinkedServerOrigin('https://vps.example.com/'), 'https://vps.example.com');
  assert.equal(validateLinkedServerOrigin('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(validateLinkedServerOrigin('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.equal(validateLinkedServerOrigin('http://[::1]:8787'), 'http://[::1]:8787');

  const cases = [
    ['', 'ORIGIN_EMPTY'],
    ['   ', 'ORIGIN_EMPTY'],
    [null, 'ORIGIN_EMPTY'],
    ['https://example.com\r\n', 'ORIGIN_CONTROL_CHARS'],
    ['https://example.com\0', 'ORIGIN_CONTROL_CHARS'],
    ['node.example.com', 'ORIGIN_MISSING_SCHEME'],
    ['127.0.0.1:8787', 'ORIGIN_MISSING_SCHEME'],
    ['localhost:8080', 'ORIGIN_MISSING_SCHEME'],
    ['ftp://example.com', 'ORIGIN_UNSUPPORTED_SCHEME'],
    ['ws://127.0.0.1:8787', 'ORIGIN_UNSUPPORTED_SCHEME'],
    ['wss://example.com', 'ORIGIN_UNSUPPORTED_SCHEME'],
    ['javascript:alert(1)', 'ORIGIN_UNSUPPORTED_SCHEME'],
    ['http://user:pass@localhost:8080', 'ORIGIN_EMBEDDED_CREDENTIALS'],
    ['https://user:pass@example.com?foo=1', 'ORIGIN_EMBEDDED_CREDENTIALS'],
    ['https://example.com/path', 'ORIGIN_NOT_BARE'],
    ['https://example.com?foo=1', 'ORIGIN_NOT_BARE'],
    ['https://example.com#frag', 'ORIGIN_NOT_BARE'],
    ['https://example.com?', 'ORIGIN_NOT_BARE'],
    ['http://0.0.0.0:8787', 'ORIGIN_UNSPECIFIED_BIND'],
    ['http://[::]:8787', 'ORIGIN_UNSPECIFIED_BIND'],
    ['http://public.example.com', 'ORIGIN_PUBLIC_HTTP'],
  ];

  for (const [input, expectedReason] of cases) {
    assert.throws(
      () => validateLinkedServerOrigin(input),
      (err) => err instanceof CloudValidationError
        && err.code === 'VALIDATION_ERROR'
        && err.reason === expectedReason,
      `expected ${expectedReason} for ${JSON.stringify(input)}`,
    );
  }
});

test('normalizeOidcProviderId, normalizeNonEmptyText, toFiniteMs, and toNullableMs handle edge cases', () => {
  assert.equal(normalizeOidcProviderId(undefined), 'wisle');
  assert.equal(normalizeOidcProviderId(null), 'wisle');
  assert.equal(normalizeOidcProviderId(''), 'wisle');
  assert.equal(normalizeOidcProviderId('custom_provider-1'), 'custom_provider-1');
  assert.throws(
    () => normalizeOidcProviderId('UPPER_CASE'),
    (err) => err instanceof CloudValidationError && err.code === 'VALIDATION_ERROR' && err.reason === 'INVALID_PROVIDER_ID',
  );

  assert.equal(normalizeNonEmptyText('  abc  ', 'id', 10), 'abc');
  assert.throws(
    () => normalizeNonEmptyText('a\nb', 'id', 10),
    (err) => err instanceof CloudValidationError && err.code === 'VALIDATION_ERROR',
  );

  assert.equal(toFiniteMs(1234.9), 1234);
  assert.equal(toFiniteMs(-5), 0);
  assert.equal(toFiniteMs('nan'), 0);

  assert.equal(toNullableMs(null), null);
  assert.equal(toNullableMs(undefined), null);
  assert.equal(toNullableMs(''), null);
  assert.equal(toNullableMs(-1), null);
  assert.equal(toNullableMs(42.8), 42);
});

test('normalizeLinkedServerItem, parseLinkedServerSecretReceipt, and buildLinkedServerUpdatePayload enforce strict booleans', () => {
  const item = normalizeLinkedServerItem({
    id: 'ls_1',
    name: 'Node 1',
    serverOrigin: 'https://node.example.com/',
    oidcClientId: 'woc_1',
    redirectUri: 'https://node.example.com/cb',
    allowAnyWisleUser: 'false',
    oidcClientSecret: 'secret_strip_me',
    createdAtMs: 10,
    updatedAtMs: 20,
    lastUsedAtMs: '',
  });
  assert.equal(item.serverOrigin, 'https://node.example.com');
  assert.equal(item.allowAnyWisleUser, false);
  assert.equal(item.lastUsedAtMs, null);
  assert.equal('oidcClientSecret' in item, false);

  const receipt = parseLinkedServerSecretReceipt({
    server: {
      id: 'ls_1',
      name: 'Node 1',
      serverOrigin: 'https://node.example.com',
      oidcClientId: 'woc_1',
      redirectUri: 'https://node.example.com/cb',
      allowAnyWisleUser: true,
    },
    oidcClientSecret: 'wos_123',
    oidcEnvSnippet: 'OIDC_CLIENT_ID=woc_1\nOIDC_CLIENT_SECRET=wos_123',
  }, 'https://whaleisle.net');
  assert.equal(receipt.oidcIssuer, 'https://whaleisle.net');
  assert.equal(receipt.server.allowAnyWisleUser, true);

  assert.throws(
    () => parseLinkedServerSecretReceipt(null, 'https://whaleisle.net'),
    (err) => err instanceof CloudValidationError && err.code === 'INVALID_RESPONSE',
  );
  assert.throws(
    () => buildLinkedServerUpdatePayload({ allowAnyWisleUser: 'false' }),
    (err) => err instanceof CloudValidationError && err.code === 'VALIDATION_ERROR' && err.reason === 'ALLOW_ANY_NOT_BOOLEAN',
  );
  assert.throws(
    () => buildLinkedServerUpdatePayload({}),
    (err) => err instanceof CloudValidationError && err.code === 'VALIDATION_ERROR' && err.reason === 'UPDATE_EMPTY',
  );
  assert.deepEqual(
    buildLinkedServerUpdatePayload({ name: '  Renamed  ', serverId: null, allowAnyWisleUser: false }),
    { name: 'Renamed', serverId: null, allowAnyWisleUser: false },
  );
});

test('normalizeSubscriptionSummary enforces allowlists, non-negative clamps, nullable IDs, and strict enforcementEnabled', () => {
  assert.equal(normalizeSubscriptionSummary(null), null);
  assert.equal(normalizeSubscriptionSummary([]), null);

  const normalized = normalizeSubscriptionSummary({
    planId: 'enterprise_invalid',
    includedComputeMinutes: -100,
    usedComputeMinutes: -20,
    remainingComputeMinutes: -5,
    allowedMachineSizes: ['s_1c2g', 'gpu_8x', 'm_2c4g'],
    defaultMachineSize: 'gpu_8x',
    activeSandboxes: -2,
    maxConcurrentSandboxes: -1,
    sandboxDiskGb: -10,
    bundleStorageGb: -5,
    maxSyncedCredentials: -3,
    enforcementEnabled: 'false',
  });
  assert.deepEqual(normalized, {
    subscriptionId: null,
    ownerUserId: null,
    planId: 'free',
    planName: 'Free',
    status: 'active',
    billingCycle: 'monthly',
    source: 'default',
    includedComputeMinutes: 0,
    usedComputeMinutes: 0,
    remainingComputeMinutes: 0,
    currentPeriodStartMs: null,
    currentPeriodEndMs: null,
    activeSandboxes: 0,
    maxConcurrentSandboxes: 0,
    allowedMachineSizes: ['s_1c2g', 'm_2c4g'],
    defaultMachineSize: 's_1c2g',
    sandboxDiskGb: 0,
    bundleStorageGb: 0,
    allowCloudSandbox: false,
    allowHandoff: false,
    allowBundleSync: false,
    maxSyncedCredentials: 0,
    enforcementEnabled: false,
    paidBillingEnabled: true,
  });

  const freeBeta = normalizeSubscriptionSummary({
    subscriptionId: 'sub_free_beta',
    ownerUserId: 'usr_1',
    planId: 'free',
    planName: 'Free Beta',
    includedComputeMinutes: 600,
    usedComputeMinutes: 0,
    remainingComputeMinutes: 600,
    allowedMachineSizes: ['s_2c2g'],
    defaultMachineSize: 's_2c2g',
    allowCloudSandbox: true,
    allowHandoff: true,
    allowBundleSync: true,
    paidBillingEnabled: false,
    enforcementEnabled: true,
  });
  assert.equal(freeBeta?.planId, 'free');
  assert.equal(freeBeta?.planName, 'Free Beta');
  assert.deepEqual(freeBeta?.allowedMachineSizes, ['s_2c2g']);
  assert.equal(freeBeta?.defaultMachineSize, 's_2c2g');
  assert.equal(freeBeta?.allowCloudSandbox, true);
  assert.equal(freeBeta?.paidBillingEnabled, false);
  assert.equal(freeBeta?.remainingComputeMinutes, 600);

  const proDefaults = normalizeSubscriptionSummary({
    subscriptionId: 'sub_pro',
    ownerUserId: 'usr_1',
    planId: ' PRO ',
    includedComputeMinutes: 1000,
    usedComputeMinutes: 250,
    enforcementEnabled: true,
  });
  assert.equal(proDefaults?.planId, 'pro');
  assert.equal(proDefaults?.planName, 'Pro');
  assert.equal(proDefaults?.remainingComputeMinutes, 750);
  assert.deepEqual(proDefaults?.allowedMachineSizes, ['s_1c2g', 'm_2c4g']);
  assert.equal(proDefaults?.defaultMachineSize, 's_1c2g');
  assert.equal(proDefaults?.allowCloudSandbox, true);
  assert.equal(proDefaults?.maxSyncedCredentials, 100);
  assert.equal(proDefaults?.enforcementEnabled, true);
});
