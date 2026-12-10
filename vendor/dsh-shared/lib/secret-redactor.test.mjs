import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  REDACTED_MARKER,
  REDACTION_FAILURE_TEXT,
  DEFAULT_REDACTION_PROFILE,
  REDACTION_PROFILES,
  isBenignIdentifier,
  deriveSecretVariants,
  createSecretRedactor,
  redactText,
} from './secret-redactor.mjs';

const require = createRequire(import.meta.url);

describe('dsh-shared secret-redactor (ESM + CJS)', () => {
  test('active secret pool redacts >=8 char literal, URL-encoded, and Base64 variants and honors unregister', () => {
    const redactor = createSecretRedactor();
    assert.equal(redactor.registerSecret('short', '1234567'), null);
    assert.equal(redactor.pool.size(), 0);

    const canary = 'wisle+canary/secret=2026!';
    const id = redactor.registerSecret('canary-1', canary);
    assert.equal(id, 'canary-1');
    assert.equal(redactor.pool.size(), 1);

    const urlEncoded = encodeURIComponent(canary);
    const base64 = Buffer.from(canary, 'utf8').toString('base64');
    const base64Url = Buffer.from(canary, 'utf8').toString('base64url');
    assert.ok(deriveSecretVariants(canary).includes(urlEncoded));
    assert.ok(deriveSecretVariants(canary).includes(base64));

    const payload = `raw=${canary} url=${urlEncoded} b64=${base64} b64u=${base64Url}`;
    const res = redactor.redactText(payload);
    assert.equal(res.ok, true);
    assert.equal(res.redacted, true);
    assert.equal(res.text.includes(canary), false);
    assert.equal(res.text.includes(urlEncoded), false);
    assert.equal(res.text.includes(base64), false);
    assert.equal(res.text.includes(base64Url), false);

    assert.equal(redactor.unregisterSecret('canary-1'), true);
    assert.equal(redactor.pool.size(), 0);
    assert.equal(redactor.redactText(`echo ${canary}`).text, `echo ${canary}`);
  });

  test('tool-output profile protects source code, npm specs, and container digests while still redacting real tokens and protocol URLs', () => {
    assert.equal(DEFAULT_REDACTION_PROFILE, 'tool-output');
    assert.deepEqual(REDACTION_PROFILES, ['tool-output', 'memory', 'audit']);

    const redactor = createSecretRedactor({ profile: 'tool-output' });
    const safeCodeSamples = [
      'const token = getToken();',
      'const dep = "npm:lodash-es@4.17.21";',
      'image: nginx:1.25@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      'export const apiKey = readConfig("api_key");',
    ];
    for (const line of safeCodeSamples) {
      const res = redactor.redactText(line, { profile: 'tool-output' });
      assert.equal(res.ok, true);
      assert.equal(res.redacted, false, `tool-output must not corrupt: ${line}`);
      assert.equal(res.text, line);
    }

    // Real secrets & protocol-prefixed credential URLs are still caught in tool-output.
    const realSecrets = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'const k = "sk-proj-abcdef1234567890";',
      'const gh = "ghp_1234567890abcdefghij";',
      'https://alice:superSecretPass@db.internal:5432/prod',
    ];
    for (const sample of realSecrets) {
      const res = redactor.redactText(sample, { profile: 'tool-output' });
      assert.equal(res.ok, true);
      assert.equal(res.redacted, true, `tool-output must redact: ${sample}`);
      assert.ok(res.text.includes(REDACTED_MARKER));
    }

    // Structured code AST/JSON objects keep non-secret fields intact under tool-output.
    const codeObj = redactor.redactValue({ token: 'getToken()', image: 'nginx:1.25@sha256:1234' }, { profile: 'tool-output' });
    assert.equal(codeObj.token, 'getToken()');
    assert.equal(codeObj.image, 'nginx:1.25@sha256:1234');
  });

  test('memory and audit profiles cover all four legacy SECRET_PATTERNS copies', () => {
    const redactor = createSecretRedactor();
    const samples = [
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'token=sk-proj-abcdef1234567890',
      'anthropic sk-ant-api03-abcdef123456',
      'github ghp_1234567890abcdefghij',
      'fine github_pat_11ABCDEF12345678901234',
      'gitlab glpat-abcdef12345678901234',
      'slack xoxb-1234567890-abcdef',
      'google AIzaSyD1234567890abcdefghijklmnopqr',
      'aws AKIAIOSFODNN7EXAMPLE',
      'url https://alice:superSecretPass@db.internal:5432/prod',
      'bare bob:pass9876@redis.local',
      'config webhook_secret="whsec_verysecretvalue"',
      'json {"refresh_token": "rt_999999999999"}',
      'account_key=acct_secret_value_1234',
    ];
    for (const profile of /** @type {const} */ (['memory', 'audit'])) {
      for (const sample of samples) {
        const res = redactor.redactText(sample, { profile });
        assert.equal(res.ok, true, `expected ok (${profile}) for ${sample}`);
        assert.equal(res.redacted, true, `expected redaction (${profile}) for ${sample}`);
        assert.ok(res.text.includes(REDACTED_MARKER), `expected marker in ${res.text}`);
      }
    }
    // Idempotence: already-redacted output does not double-redact.
    const once = redactor.redactText('api_key=super_secret_12345', { profile: 'audit' });
    const twice = redactor.redactText(once.text, { profile: 'audit' });
    assert.equal(twice.redacted, false);
    assert.equal(twice.text, once.text);
  });

  test('preserves ordinary UUIDs and 40-char Git commit SHAs without false positives', () => {
    const redactor = createSecretRedactor();
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const sha = '70a357bf24c1234567890abcdef1234567890abc';
    assert.equal(isBenignIdentifier(uuid), true);
    assert.equal(isBenignIdentifier(sha), true);

    const text = `session=${uuid} commit=${sha} author=git@github.com time=12:30@room`;
    for (const profile of /** @type {const} */ (['tool-output', 'memory', 'audit'])) {
      const res = redactor.redactText(text, { profile });
      assert.equal(res.ok, true);
      assert.equal(res.redacted, false);
      assert.equal(res.text, text);
    }

    const obj = redactor.redactValue({
      sessionId: uuid,
      headSha: sha,
      password: 'plain-password-123',
      nested: { note: `ref ${sha}` },
    }, { profile: 'audit' });
    assert.equal(obj.sessionId, uuid);
    assert.equal(obj.headSha, sha);
    assert.equal(obj.password, REDACTED_MARKER);
    assert.equal(obj.nested.note, `ref ${sha}`);
  });

  test('fails closed and NEVER returns raw plaintext on internal engine errors or invalid profile', () => {
    const broken = createSecretRedactor({
      // Deliberately inject non-RegExp to simulate engine failure.
      extraPatterns: [/** @type {any} */ ('not-a-regex')],
    });
    const secretLine = 'SUPER_SECRET_RAW_PAYLOAD_DO_NOT_LEAK';
    const res = broken.redactText(secretLine);
    assert.equal(res.ok, false);
    assert.equal(res.redacted, true);
    assert.equal(res.errorCode, 'REDACTION_ENGINE_FAILURE');
    assert.equal(res.text, REDACTION_FAILURE_TEXT);
    assert.equal(res.text.includes(secretLine), false);
    assert.equal(broken.containsSecret(secretLine), true);

    const redactor = createSecretRedactor();
    const invalidProfileRes = redactor.redactText(secretLine, { profile: /** @type {any} */ ('unknown-profile') });
    assert.equal(invalidProfileRes.ok, false);
    assert.equal(invalidProfileRes.text, REDACTION_FAILURE_TEXT);

    const hostile = {};
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });
    const out = redactor.redactValue(hostile);
    assert.equal(out.boom, REDACTION_FAILURE_TEXT);
  });

  test('streaming redactor catches split secrets AND suppresses multi-chunk PEM private keys (>256 chars) completely', () => {
    const redactor = createSecretRedactor();
    const secret = 'wisle_stream_canary_token_987654321';
    redactor.registerSecret('stream', secret);
    const stream = redactor.createStreamRedactor({ lookbehindChars: 80 });
    const part1 = `${'a'.repeat(100)} ${secret.slice(0, 15)}`;
    const part2 = `${secret.slice(15)} ${'b'.repeat(100)}`;
    const r1 = stream.push(part1);
    const r2 = stream.push(part2);
    const r3 = stream.flush();
    const full = r1.text + r2.text + r3.text;
    assert.equal(full.includes(secret), false);
    assert.ok(full.includes(REDACTED_MARKER));

    // Multi-chunk 25-line RSA PEM key (>1600 chars) split at char 600, plus split BEGIN/END headers.
    const pemLines = Array.from({ length: 25 }, (_, i) => `MIIEowIBAAKCAQEAline${String(i).padStart(2, '0')}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd`);
    const pemBlock = [
      '-----BEGIN RSA PRIVATE KEY-----',
      ...pemLines,
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const doc = `prefix-ok\n${pemBlock}\nsuffix-ok`;
    assert.ok(pemBlock.length > 1500);

    // Case A: split right at char 600 inside PEM body.
    const pemStreamA = redactor.createStreamRedactor({ profile: 'tool-output' });
    const outA = pemStreamA.push(doc.slice(0, 600)).text
      + pemStreamA.push(doc.slice(600)).text
      + pemStreamA.flush().text;
    assert.equal(outA, `prefix-ok\n${REDACTED_MARKER}\nsuffix-ok`);
    for (const line of pemLines) {
      assert.equal(outA.includes(line), false, `PEM body line leaked: ${line}`);
    }

    // Case B: BEGIN and END headers themselves split across chunk boundaries.
    const pemStreamB = redactor.createStreamRedactor({ profile: 'tool-output' });
    const beginSplit = doc.indexOf('RSA PRIVATE');
    const endSplit = doc.indexOf('END RSA') + 5;
    const outB = pemStreamB.push(doc.slice(0, beginSplit)).text
      + pemStreamB.push(doc.slice(beginSplit, 700)).text
      + pemStreamB.push(doc.slice(700, endSplit)).text
      + pemStreamB.push(doc.slice(endSplit)).text
      + pemStreamB.flush().text;
    assert.equal(outB, `prefix-ok\n${REDACTED_MARKER}\nsuffix-ok`);

    // Case C: truncated PEM key with no END before EOF drops all body lines.
    const pemStreamC = redactor.createStreamRedactor({ profile: 'tool-output' });
    const truncated = `before\n-----BEGIN PRIVATE KEY-----\n${pemLines.join('\n')}`;
    const outC = pemStreamC.push(truncated.slice(0, 400)).text
      + pemStreamC.push(truncated.slice(400)).text
      + pemStreamC.flush().text;
    assert.equal(outC, `before\n${REDACTED_MARKER}`);
  });

  test('works cleanly in browser-like environments without global Buffer', () => {
    const canary = 'wisle+browser/密钥=2026?ok';
    const expectedB64 = Buffer.from(canary, 'utf8').toString('base64');
    const expectedB64Url = Buffer.from(canary, 'utf8').toString('base64url');
    const savedBuffer = globalThis.Buffer;
    try {
      // Simulate browser global where Buffer is absent
      Object.defineProperty(globalThis, 'Buffer', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const redactor = createSecretRedactor();
      const id = redactor.registerSecret('browser-canary', canary);
      assert.equal(id, 'browser-canary');

      const outRegistered = redactor.redactText(
        `lit=${canary} b64=${expectedB64} url=${expectedB64Url}`,
        { profile: 'memory' },
      );
      assert.equal(outRegistered.ok, true);
      assert.equal(outRegistered.redacted, true);
      assert.equal(outRegistered.text.includes(canary), false);
      assert.equal(outRegistered.text.includes(expectedB64), false);
      assert.equal(outRegistered.text.includes(expectedB64Url), false);

      const extraCanary = 'extra_secret_browser_9988';
      const outExtra = redactor.redactText(
        `safe-prefix extra=${extraCanary}`,
        { profile: 'tool-output', extraSecrets: [extraCanary] },
      );
      assert.equal(outExtra.ok, true);
      assert.equal(outExtra.redacted, true);
      assert.equal(outExtra.text.includes('safe-prefix'), true);
      assert.equal(outExtra.text.includes(extraCanary), false);
    } finally {
      Object.defineProperty(globalThis, 'Buffer', {
        value: savedBuffer,
        configurable: true,
        writable: true,
      });
    }
  });

  test('CJS facade and desktop dual-layout loader share the exact same singleton active secret pool as ESM', () => {
    const cjs = require('./secret-redactor.cjs');
    const desktopLoader = require('../../../src/shared/secret-redactor.js');
    assert.equal(cjs.DEFAULT_REDACTION_PROFILE, 'tool-output');
    assert.equal(desktopLoader.REDACTED_MARKER, REDACTED_MARKER);
    const canary = 'cjs_esm_shared_canary_424242';
    const id = cjs.registerActiveSecret('cjs-shared', canary);
    try {
      const esmRes = redactText(`val=${canary}`);
      const loaderRes = desktopLoader.redactText(`val=${canary}`);
      assert.equal(esmRes.redacted, true);
      assert.equal(esmRes.text.includes(canary), false);
      assert.equal(loaderRes.redacted, true);
      assert.equal(loaderRes.text.includes(canary), false);
    } finally {
      cjs.unregisterActiveSecret(id);
    }
  });
});
