'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { accountView, validateBrowserDestination } = require('./account-backend');
const { connectWelcome } = require('./welcome-backend');
const { resolveDesktopStartupLocale, resolveDesktopLocale } = require('./desktop-locale');

const signedOut = {
  status: 'signed-out',
  links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/topup' },
  attempt: null,
};

test('accountView validates shape and projects only UI-safe fields', () => {
  const view = accountView(signedOut);
  assert.equal(view.status, 'signed-out');
  assert.equal(view.attempt, null);
  assert.throws(() => accountView({ status: 'weird', attempt: null, links: signedOut.links }), /invalid state/);
  assert.throws(() => accountView({ ...signedOut, links: { usageUrl: 'file:///x', topUpUrl: signedOut.links.topUpUrl } }), /invalid browser destination/);
  const waiting = {
    ...signedOut,
    attempt: { id: 'a1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/auth?x=1', secret: 'nope' },
  };
  const v2 = accountView(waiting);
  assert.equal(v2.attempt.phase, 'waiting-browser');
  assert.equal(v2.attempt.secret, undefined);
});

test('browser destinations: https or loopback-http only, no credentials', () => {
  assert.doesNotThrow(() => validateBrowserDestination('https://example.com/x'));
  assert.doesNotThrow(() => validateBrowserDestination('http://127.0.0.1:3080/x'));
  assert.throws(() => validateBrowserDestination('http://example.com/x'));
  assert.throws(() => validateBrowserDestination('https://u:p@example.com/x'));
  assert.throws(() => validateBrowserDestination('file:///etc/passwd'));
});

test('welcome save validates key shape before writing', async () => {
  const backend = connectWelcome('http://127.0.0.1:3080', () => 'session=x');
  assert.deepEqual(await backend.save(''), { ok: false });
  assert.deepEqual(await backend.save('has space'), { ok: false });
  assert.deepEqual(await backend.save('KEY="quoted"'), { ok: false });
});

test('locale resolution follows preference then OS languages', () => {
  assert.equal(resolveDesktopLocale('zh-CN').id, 'zh-CN');
  assert.equal(resolveDesktopLocale('en-US').id, 'en');
  assert.equal(resolveDesktopLocale('ja-JP').id, 'ja');
  assert.equal(resolveDesktopStartupLocale('zh', []).id, 'zh-CN');
  assert.equal(resolveDesktopStartupLocale(null, ['de-DE', 'zh-TW']).id, 'de');
  assert.equal(resolveDesktopStartupLocale(null, ['ko-KR', 'ar-SA']).id, 'en');
});

async function withMockRpc(handlers, run) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    calls.push({ url: String(input), method: body.method, args: body.payload?.args });
    const handler = handlers[body.method];
    if (!handler) throw new Error(`unexpected RPC method: ${body.method}`);
    const value = await handler(body.payload?.args);
    return {
      ok: true,
      json: async () => ({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value },
      }),
    };
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('welcome readStartupPreferences parses valid ui-theme values in a single settings/describe call', async () => {
  for (const preference of ['light', 'dark', 'system']) {
    await withMockRpc({
      'settings/describe': () => ({
        namespaces: [
          { ns: 'locale', value: { preference: 'en-US' } },
          { ns: 'ui-theme', value: { preference } },
        ],
      }),
    }, async (calls) => {
      const backend = connectWelcome('http://127.0.0.1:3080', () => 'session=x');
      const prefs = await backend.readStartupPreferences();
      assert.deepEqual(prefs, { localePreference: 'en-US', themePreference: preference });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'settings/describe');
    });
  }
});

test('welcome readStartupPreferences and read handle missing and invalid ui-theme values', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    await withMockRpc({
      'settings/describe': () => ({
        namespaces: [
          { ns: 'locale', value: {} },
        ],
      }),
    }, async () => {
      const backend = connectWelcome('http://127.0.0.1:3080', () => 'session=x');
      const prefs = await backend.readStartupPreferences();
      assert.deepEqual(prefs, { localePreference: null, themePreference: 'system' });
      assert.equal(warnings.length, 0);
    });

    await withMockRpc({
      'settings/describe': () => ({
        namespaces: [
          { ns: 'locale', value: { preference: 'zh-CN' } },
          { ns: 'ui-theme', value: { preference: 'sepia' } },
        ],
      }),
      'llm/listConfigurableProviders': () => [],
      'account/getState': () => signedOut,
    }, async () => {
      const backend = connectWelcome('http://127.0.0.1:3080', () => 'session=x');
      const prefs = await backend.readStartupPreferences();
      assert.deepEqual(prefs, { localePreference: 'zh-CN', themePreference: 'system' });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /invalid Host theme preference/);

      const state = await backend.read();
      assert.equal(state.localePreference, 'zh-CN');
      assert.equal(state.themePreference, 'system');
      assert.equal(warnings.length, 2);
    });
  } finally {
    console.warn = originalWarn;
  }
});
