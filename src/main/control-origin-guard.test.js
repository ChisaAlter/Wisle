'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CAPTAIN_CLOUD_CONTROL_SCOPE,
  isCaptainCloudControlRoute,
  isInternalControlScope,
  listRegisteredInternalScopes,
  registerControlOrigin,
  unregisterControlOrigin,
  getRegisteredControlOrigins,
  registerControlSecret,
  unregisterControlSecret,
  stripControlBridgeSecretsFromEnv,
  checkTargetAgainstControlOrigins,
  assertTargetNotBlockedControlOrigin,
  assertUrlNotBlockedControlOrigin,
  isControlOriginSsrfError,
  guardedCloudFetch,
} = require('./control-origin-guard');

test('control-origin-guard tracks scopes, strips bridge secrets, and blocks control-origin SSRF and 3xx redirects', async () => {
  assert.equal(isInternalControlScope(CAPTAIN_CLOUD_CONTROL_SCOPE), true);
  assert.equal(isInternalControlScope('unknown-scope'), false);
  assert.ok(listRegisteredInternalScopes().includes(CAPTAIN_CLOUD_CONTROL_SCOPE));
  assert.equal(isCaptainCloudControlRoute('POST', '/desktop/decision-ledger'), true);
  assert.equal(isCaptainCloudControlRoute('GET', '/desktop/state'), false);

  const testOrigin = 'http://127.0.0.1:49123';
  const testSecret = 'dsh_test_secret_token_value_12345';
  registerControlOrigin(testOrigin);
  registerControlSecret(testSecret);
  try {
    assert.ok(getRegisteredControlOrigins().includes(testOrigin));
    const cleaned = stripControlBridgeSecretsFromEnv({
      PATH: '/usr/bin',
      DSH_DESKTOP_INSTALL_TOKEN: 'abc',
      CUSTOM_LEAK: testSecret,
    });
    assert.equal(cleaned.PATH, '/usr/bin');
    assert.equal(cleaned.DSH_DESKTOP_INSTALL_TOKEN, undefined);
    assert.equal(cleaned.CUSTOM_LEAK, undefined);

    const verdict = await checkTargetAgainstControlOrigins({ targetHost: 'localhost', targetPort: 49123 });
    assert.equal(verdict.blocked, true);

    await assert.rejects(
      () => assertTargetNotBlockedControlOrigin({ targetHost: '127.0.0.1', targetPort: 49123 }),
      (err) => isControlOriginSsrfError(err),
    );
    await assert.rejects(
      () => assertUrlNotBlockedControlOrigin('http://localhost:49123/install'),
      (err) => isControlOriginSsrfError(err),
    );

    const okRes = await guardedCloudFetch(
      'https://example.test/ping',
      {},
      {
        lookupImpl: async () => [{ address: '93.184.216.34' }],
        fetchImpl: /** @type {any} */ (async () => ({ ok: true, status: 200, type: 'basic', headers: new Headers() })),
      },
    );
    assert.equal(okRes.status, 200);

    await assert.rejects(
      () => guardedCloudFetch(
        'https://example.test/redir',
        {},
        {
          lookupImpl: async () => [{ address: '93.184.216.34' }],
          fetchImpl: /** @type {any} */ (async () => ({
            ok: false,
            status: 302,
            type: 'basic',
            headers: new Headers({ location: 'http://127.0.0.1:49123/install' }),
          })),
        },
      ),
      (err) => isControlOriginSsrfError(err),
    );
  } finally {
    unregisterControlOrigin(testOrigin);
    unregisterControlSecret(testSecret);
  }
});
