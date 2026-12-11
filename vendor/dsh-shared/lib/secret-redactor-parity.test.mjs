import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as desktop from './secret-redactor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SESSION_LIB = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'core', 'session', 'lib', 'index.js');
const TOOLS_LIB = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'core', 'tools', 'lib', 'index.js');

const require = createRequire(import.meta.url);
/** @type {typeof import('fast-check')} */
let fc;
try {
  fc = require('fast-check');
} catch {
  // Fallback when running from an isolated share worktree without root node_modules
  fc = require(path.join(REPO_ROOT, 'node_modules', 'fast-check'));
}

const harnessSession = await import(pathToFileURL(SESSION_LIB).href);
const harnessTools = await import(pathToFileURL(TOOLS_LIB).href);

describe('secret-redactor desktop vs Harness host lib parity', () => {
  test('all exported constants and regex source/flags match character-for-character across desktop, session, and tools', () => {
    for (const target of [harnessSession, harnessTools]) {
      assert.equal(target.REDACTED_MARKER, desktop.REDACTED_MARKER);
      assert.equal(target.REDACTION_FAILURE_TEXT, desktop.REDACTION_FAILURE_TEXT);
      assert.equal(target.MIN_ACTIVE_SECRET_LENGTH, desktop.MIN_ACTIVE_SECRET_LENGTH);
      assert.deepEqual([...target.REDACTION_PROFILES], [...desktop.REDACTION_PROFILES]);
      assert.equal(target.DEFAULT_REDACTION_PROFILE, desktop.DEFAULT_REDACTION_PROFILE);
      assert.equal(target.SECRET_KEY_NAME_RE.source, desktop.SECRET_KEY_NAME_RE.source);
      assert.equal(target.SECRET_KEY_NAME_RE.flags, desktop.SECRET_KEY_NAME_RE.flags);
      assert.equal(target.SECRET_ASSIGNMENT_PATTERN.source, desktop.SECRET_ASSIGNMENT_PATTERN.source);
      assert.equal(target.SECRET_ASSIGNMENT_PATTERN.flags, desktop.SECRET_ASSIGNMENT_PATTERN.flags);

      assert.equal(target.SECRET_TOKEN_PATTERNS.length, desktop.SECRET_TOKEN_PATTERNS.length);
      for (let i = 0; i < desktop.SECRET_TOKEN_PATTERNS.length; i += 1) {
        assert.equal(target.SECRET_TOKEN_PATTERNS[i].source, desktop.SECRET_TOKEN_PATTERNS[i].source);
        assert.equal(target.SECRET_TOKEN_PATTERNS[i].flags, desktop.SECRET_TOKEN_PATTERNS[i].flags);
      }

      assert.equal(target.CREDENTIAL_URL_PATTERNS.length, desktop.CREDENTIAL_URL_PATTERNS.length);
      for (let i = 0; i < desktop.CREDENTIAL_URL_PATTERNS.length; i += 1) {
        assert.equal(target.CREDENTIAL_URL_PATTERNS[i].source, desktop.CREDENTIAL_URL_PATTERNS[i].source);
        assert.equal(target.CREDENTIAL_URL_PATTERNS[i].flags, desktop.CREDENTIAL_URL_PATTERNS[i].flags);
      }
    }
  });

  test('deriveSecretVariants and redactText produce identical outputs across all 3 profiles, false-positive defenses, ReDoS, and idempotency', () => {
    const secrets = [
      'short',
      'wisle+canary/secret=2026!',
      'wisle+中文/密钥=2026?ok',
      'Bearer_custom_secret_token_99',
    ];
    for (const s of secrets) {
      assert.deepEqual(harnessSession.deriveSecretVariants(s), desktop.deriveSecretVariants(s));
    }

    const dRedactor = desktop.createSecretRedactor();
    const hRedactor = harnessSession.createSecretRedactor();
    dRedactor.registerSecret('k1', 'wisle+canary/secret=2026!');
    hRedactor.registerSecret('k1', 'wisle+canary/secret=2026!');

    const samples = [
      '',
      'const token = getToken();',
      'const dep = "npm:lodash-es@4.17.21";',
      'image: nginx:1.25@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      'https://localhost:3000?email=alice@example.com',
      'https://localhost:3000#email=alice@example.com',
      'redis://:pass1234@127.0.0.1:6379/0',
      'amqps://alice:superpass@broker.internal:5671',
      'bob:pass9876@127.0.0.1:6379',
      'mailto:alice@example.com',
      'foo:barbaz@1.2.3',
      'password="my super secret phrase"',
      'password="my \\"escaped\\" secret"',
      "token='single quoted secret value'",
      'password=""',
      'password="none"',
      'password=[REDACTED]RealSecret123',
      'password="[REDACTED]RealSecret"',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'sk-proj-abcdef1234567890 ghp_1234567890abcdefghij AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----',
      `raw=wisle+canary/secret=2026! url=${encodeURIComponent('wisle+canary/secret=2026!')}`,
      'session=550e8400-e29b-41d4-a716-446655440000 commit=70a357bf24c1234567890abcdef1234567890abc',
    ];

    for (const profile of /** @type {const} */ (['tool-output', 'memory', 'audit'])) {
      for (const sample of samples) {
        const dRes = dRedactor.redactText(sample, { profile });
        const hRes = hRedactor.redactText(sample, { profile });
        assert.deepEqual(hRes, dRes, `mismatch for profile=${profile} sample=${sample}`);

        // Idempotency parity
        const dRes2 = dRedactor.redactText(dRes.text, { profile });
        const hRes2 = hRedactor.redactText(hRes.text, { profile });
        assert.deepEqual(hRes2, dRes2, `idempotency mismatch for profile=${profile} sample=${sample}`);
        assert.equal(dRes2.redacted, false, `expected idempotent output for profile=${profile} sample=${sample}`);
      }
    }

    // ReDoS parity (< 50ms for 60 KB input in both implementations)
    const redosInput = 'a.'.repeat(30_000);
    for (const [label, engine] of /** @type {const} */ ([['desktop', dRedactor], ['harness', hRedactor]])) {
      const t0 = performance.now();
      const res = engine.redactText(redosInput, { profile: 'audit' });
      const elapsed = performance.now() - t0;
      assert.equal(res.ok, true);
      assert.ok(elapsed < 50, `${label} ReDoS exceeded 50ms: ${elapsed.toFixed(1)}ms`);
    }
  });

  test('createStreamRedactor parity across fast-check arbitrary splits, long JWTs, and sticky PEM', () => {
    const dRedactor = desktop.createSecretRedactor();
    const hRedactor = harnessSession.createSecretRedactor();
    dRedactor.registerSecret('s1', 'wisle_stream_parity_secret_2026');
    hRedactor.registerSecret('s1', 'wisle_stream_parity_secret_2026');

    const longJwt = `eyJ${'a'.repeat(300)}.${'b'.repeat(300)}.${'c'.repeat(300)}`;
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAline01\nMIIEowIBAAKCAQEAline02\n-----END RSA PRIVATE KEY-----';
    const docs = [
      { profile: /** @type {const} */ ('tool-output'), text: `ok Authorization: Bearer ${longJwt} secret=wisle_stream_parity_secret_2026 end` },
      { profile: /** @type {const} */ ('tool-output'), text: `before\n${pem}\nafter ghp_1234567890abcdefghij` },
      { profile: /** @type {const} */ ('memory'), text: 'line1\npassword="my super secret phrase"\nline3 bob:pass9876@127.0.0.1\n' },
    ];

    for (const { profile, text } of docs) {
      const expected = dRedactor.redactText(text, { profile }).text;
      assert.equal(hRedactor.redactText(text, { profile }).text, expected);

      fc.assert(
        fc.property(
          fc.array(fc.integer({ min: 1, max: 64 }), { minLength: 1, maxLength: 80 }),
          (chunkSizes) => {
            const ds = dRedactor.createStreamRedactor({ profile, lookbehindChars: 96 });
            const hs = hRedactor.createStreamRedactor({ profile, lookbehindChars: 96 });
            let dOut = '';
            let hOut = '';
            let pos = 0;
            let idx = 0;
            while (pos < text.length) {
              const size = chunkSizes[idx % chunkSizes.length];
              idx += 1;
              const chunk = text.slice(pos, pos + size);
              pos += size;
              const dr = ds.push(chunk);
              const hr = hs.push(chunk);
              assert.deepEqual(hr, dr);
              dOut += dr.text;
              hOut += hr.text;
            }
            const df = ds.flush();
            const hf = hs.flush();
            assert.deepEqual(hf, df);
            dOut += df.text;
            hOut += hf.text;
            assert.equal(dOut, expected);
            assert.equal(hOut, expected);
          },
        ),
        { numRuns: 30 },
      );
    }
  });

  test('redactValue and redactValueWithStatus parity on DAGs, cycles, built-ins, class instances, markers, and throwing getters', () => {
    const dRedactor = desktop.createSecretRedactor();
    const hRedactor = harnessSession.createSecretRedactor();

    const makeFixture = () => {
      const shared = { secret: 'sk-proj-abcdef1234567890', count: 42 };
      const cyc = { label: 'cycle' };
      cyc.self = cyc;
      class CustomBox {
        constructor(v) {
          this.v = v;
        }
      }
      const hostile = {};
      Object.defineProperty(hostile, 'boom', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      return {
        dag: [shared, shared],
        cyc,
        err: new Error('failed sk-proj-abcdef1234567890'),
        url: new URL('https://alice:secret123@db.internal/db'),
        params: new URLSearchParams({ token: 'tok-9999', ok: '1' }),
        date: new Date('2026-05-01T00:00:00.000Z'),
        cleanRe: /abc/g,
        dirtyRe: /sk-proj-abcdef1234567890/,
        map: new Map([['password', 'p123456'], ['n', 1]]),
        set: new Set(['ghp_1234567890abcdefghij', 'ok']),
        buf: Buffer.from('token=sk-proj-abcdef1234567890', 'utf8'),
        cleanBox: new CustomBox('hello'),
        dirtyBox: new CustomBox('sk-proj-abcdef1234567890'),
        maxTokens: 2048,
        hasPassword: false,
        hostile,
      };
    };

    const opts = { profile: /** @type {const} */ ('audit'), marker: '<MASK>' };
    const dRes = dRedactor.redactValueWithStatus(makeFixture(), opts);
    const hRes = hRedactor.redactValueWithStatus(makeFixture(), opts);

    assert.equal(hRes.ok, dRes.ok);
    assert.equal(hRes.hadFailure, dRes.hadFailure);
    assert.equal(hRes.redacted, dRes.redacted);
    assert.equal(hRes.errorCode, dRes.errorCode);
    assert.equal(dRes.ok, false);
    assert.equal(dRes.hadFailure, true);

    const dv = /** @type {any} */ (dRes.value);
    const hv = /** @type {any} */ (hRes.value);
    assert.deepEqual(hv.dag, dv.dag);
    assert.equal(hv.cyc.self, '[CIRCULAR]');
    assert.equal(dv.cyc.self, '[CIRCULAR]');
    assert.equal(hv.err.message, dv.err.message);
    assert.equal(hv.url, dv.url);
    assert.equal(hv.params, dv.params);
    assert.equal(hv.date.toISOString(), dv.date.toISOString());
    assert.equal(hv.cleanRe.toString(), dv.cleanRe.toString());
    assert.equal(hv.dirtyRe, dv.dirtyRe);
    assert.deepEqual([...hv.map.entries()], [...dv.map.entries()]);
    assert.deepEqual([...hv.set.values()], [...dv.set.values()]);
    assert.equal(hv.buf.toString('utf8'), dv.buf.toString('utf8'));
    assert.equal(hv.cleanBox.v, dv.cleanBox.v);
    assert.deepEqual(hv.dirtyBox, dv.dirtyBox);
    assert.equal(hv.maxTokens, 2048);
    assert.equal(hv.hasPassword, false);
    assert.equal(hv.hostile.boom, desktop.REDACTION_FAILURE_TEXT);
    assert.equal(dv.hostile.boom, desktop.REDACTION_FAILURE_TEXT);
  });
});
