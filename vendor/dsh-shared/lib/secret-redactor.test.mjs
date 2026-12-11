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

  test('P0-5: ReDoS-hardened regexes finish 60 KB pathological inputs in < 50ms across all profiles', () => {
    const redactor = createSecretRedactor();
    const pathological = [
      'a.'.repeat(30_000),
      `${'a'.repeat(60_000)}:${'b'.repeat(60_000)}`,
      `password="${'x'.repeat(60_000)}`,
      `https://${'u'.repeat(60_000)}`,
      `-----BEGIN ${'A '.repeat(30_000)}`,
    ];
    for (const profile of /** @type {const} */ (['tool-output', 'memory', 'audit'])) {
      for (const input of pathological) {
        const t0 = performance.now();
        const res = redactor.redactText(input, { profile });
        const elapsedMs = performance.now() - t0;
        assert.equal(res.ok, true);
        assert.ok(elapsedMs < 50, `ReDoS regression (${profile}, len=${input.length}): ${elapsedMs.toFixed(1)}ms`);
      }
    }
  });

  test('P1-1 & P1-2: URL Basic Auth edge cases, bare URL false-positive gates, quoted/prefix-bypass assignments', () => {
    const redactor = createSecretRedactor();

    // P1-2: empty-user protocol URLs and newly covered schemes are redacted in tool-output.
    for (const url of [
      'redis://:pass1234@127.0.0.1:6379/0',
      'rediss://:superpass@cache.internal:6380',
      'amqps://guest:secretpass@mq.internal:5671/vhost',
      'sftp://deploy:mysecret@files.example.com',
    ]) {
      const res = redactor.redactText(url, { profile: 'tool-output' });
      assert.equal(res.ok, true);
      assert.equal(res.redacted, true, `expected protocol URL redacted: ${url}`);
      assert.ok(res.text.includes(`${REDACTED_MARKER}@`), `expected marker@ in ${res.text}`);
      // Idempotency
      const twice = redactor.redactText(res.text, { profile: 'tool-output' });
      assert.equal(twice.redacted, false);
      assert.equal(twice.text, res.text);
    }

    // P1-2: query/fragment emails in URLs must NOT be falsely redacted in any profile.
    for (const safeUrl of [
      'https://localhost:3000?email=alice@example.com',
      'https://localhost:3000/invite#user=bob@example.com',
      'https://example.com:8443/path/alice@example.com',
    ]) {
      for (const profile of /** @type {const} */ (['tool-output', 'memory', 'audit'])) {
        const res = redactor.redactText(safeUrl, { profile });
        assert.equal(res.ok, true);
        assert.equal(res.redacted, false, `must not false-positive (${profile}): ${safeUrl}`);
        assert.equal(res.text, safeUrl);
      }
    }

    // P1-2: bare user:pass@host in memory/audit catches IPv4 & localhost while sparing package specs & emails.
    for (const cred of ['bob:pass9876@127.0.0.1:6379', 'admin:secret123@localhost:5432']) {
      const res = redactor.redactText(cred, { profile: 'memory' });
      assert.equal(res.redacted, true, `expected bare cred redacted: ${cred}`);
      assert.ok(res.text.includes(`${REDACTED_MARKER}@`));
    }
    for (const benign of [
      'npm:lodash-es@4.17.21',
      'pnpm:react@19.0.0',
      'mailto:alice@example.com',
      'email:alice.smith@example.com',
      'docker:nginx@sha256:abcdef0123456789',
      'foo:barbaz@1.2.3-beta.1',
    ]) {
      const res = redactor.redactText(benign, { profile: 'audit' });
      assert.equal(res.redacted, false, `bare URL rule must not corrupt: ${benign}`);
      assert.equal(res.text, benign);
    }

    // P1-1: quoted multi-word secrets, escaped quotes, prefix bypass, and short benign quotes.
    const quoted = redactor.redactText('password="my super secret phrase"', { profile: 'memory' });
    assert.equal(quoted.text, `password="${REDACTED_MARKER}"`);
    assert.equal(redactor.redactText(quoted.text, { profile: 'memory' }).redacted, false);

    const escaped = redactor.redactText('password="my \\"escaped\\" secret"', { profile: 'audit' });
    assert.equal(escaped.text, `password="${REDACTED_MARKER}"`);

    const singleQuoted = redactor.redactText("token='single quoted secret value'", { profile: 'memory' });
    assert.equal(singleQuoted.text, `token='${REDACTED_MARKER}'`);

    const bypassUnquoted = redactor.redactText('password=[REDACTED]RealSecret123', { profile: 'audit' });
    assert.equal(bypassUnquoted.redacted, true);
    assert.equal(bypassUnquoted.text, `password=${REDACTED_MARKER}`);
    assert.equal(redactor.redactText(bypassUnquoted.text, { profile: 'audit' }).redacted, false);

    const bypassQuoted = redactor.redactText('password="[REDACTED]RealSecret"', { profile: 'audit' });
    assert.equal(bypassQuoted.redacted, true);
    assert.equal(bypassQuoted.text, `password="${REDACTED_MARKER}"`);

    for (const shortVal of ['password=""', 'password="none"', 'password="false"', 'password="   "']) {
      const res = redactor.redactText(shortVal, { profile: 'audit' });
      assert.equal(res.redacted, false, `short benign value must stay intact: ${shortVal}`);
      assert.equal(res.text, shortVal);
    }
  });

  test('P0-3: streaming redactor enforces sticky PEM on prefix error, holds long JWTs, and swallows oversized secrets', () => {
    // Sticky PEM when prefix redaction fails
    const broken = createSecretRedactor({ extraPatterns: [/** @type {any} */ ('broken')] });
    const stickyStream = broken.createStreamRedactor({ profile: 'tool-output' });
    const r1 = stickyStream.push('prefix-fails\n-----BEGIN RSA PRIVATE KEY-----\nSECRET_LINE_ONE\n');
    assert.equal(r1.ok, false);
    assert.equal(r1.text, REDACTION_FAILURE_TEXT);
    const r2 = stickyStream.push('SECRET_LINE_TWO_MUST_NOT_LEAK\n-----END RSA PRIVATE KEY-----\nafter');
    assert.equal(r2.text.includes('SECRET_LINE_TWO'), false);
    const r3 = stickyStream.flush();
    assert.equal(r3.text.includes('SECRET_LINE_TWO'), false);

    // 1200-char JWT split across 50-char chunks
    const redactor = createSecretRedactor();
    const longJwt = `eyJ${'a'.repeat(400)}.${'b'.repeat(400)}.${'c'.repeat(400)}`;
    const doc = `hdr Authorization: Bearer ${longJwt} done`;
    const jwtStream = redactor.createStreamRedactor({ lookbehindChars: 96, profile: 'tool-output' });
    let jwtOut = '';
    for (let i = 0; i < doc.length; i += 50) {
      jwtOut += jwtStream.push(doc.slice(i, i + 50)).text;
    }
    jwtOut += jwtStream.flush().text;
    assert.equal(jwtOut, `hdr Authorization: ${REDACTED_MARKER} done`);

    // Oversized secret > 16 KiB emits single marker and swallows tail until whitespace with zero leak
    const hugeSecret = `eyJ${'A'.repeat(20_000)}.${'B'.repeat(2_000)}.${'C'.repeat(2_000)}`;
    const hugeDoc = `start ${hugeSecret} tail-ok`;
    const hugeStream = redactor.createStreamRedactor({ profile: 'tool-output' });
    let hugeOut = '';
    for (let i = 0; i < hugeDoc.length; i += 4096) {
      hugeOut += hugeStream.push(hugeDoc.slice(i, i + 4096)).text;
    }
    hugeOut += hugeStream.flush().text;
    assert.equal(hugeOut, `start ${REDACTED_MARKER} tail-ok`);
    assert.equal(hugeOut.includes('AAAA'), false);
    assert.equal(hugeOut.includes('CCCC'), false);
  });

  test('P1-5 & P3-1: redactValueWithStatus covers DAG/cycles/budget, built-ins, class instances, and nested failures', () => {
    const redactor = createSecretRedactor();
    const secret = 'sk-proj-abcdef1234567890';

    // Shared DAG reference is NOT falsely marked [CIRCULAR]; true cycle IS marked [CIRCULAR].
    const shared = { info: `token=${secret}` };
    const dag = { a: shared, b: shared };
    const dagRes = redactor.redactValueWithStatus(dag);
    assert.equal(dagRes.ok, true);
    assert.equal(dagRes.hadFailure, false);
    assert.equal(dagRes.redacted, true);
    assert.deepEqual(dagRes.value, { a: { info: `token=${REDACTED_MARKER}` }, b: { info: `token=${REDACTED_MARKER}` } });

    const cyc = { name: 'root' };
    cyc.self = cyc;
    const cycRes = redactor.redactValueWithStatus(cyc);
    assert.equal(cycRes.ok, true);
    assert.equal(/** @type {any} */ (cycRes.value).self, '[CIRCULAR]');

    // Diamond DAG of depth 30 completes instantaneously via memoization.
    let node = { leaf: secret };
    for (let i = 0; i < 30; i += 1) node = { left: node, right: node };
    const t0 = performance.now();
    const diamondRes = redactor.redactValueWithStatus(node);
    assert.equal(diamondRes.ok, true);
    assert.ok(performance.now() - t0 < 50);

    // Node budget cap fails closed.
    const bigArr = Array.from({ length: 20 }, () => ({ x: 1 }));
    const budgetRes = redactor.redactValueWithStatus(bigArr, { maxNodes: 5 });
    assert.equal(budgetRes.ok, false);
    assert.equal(budgetRes.hadFailure, true);
    assert.equal(budgetRes.errorCode, 'REDACTION_NODE_BUDGET_EXCEEDED');

    // Built-in objects: Error, AggregateError, URL, URLSearchParams, Date, RegExp, Map, Set, Buffer/Uint8Array
    const causeErr = new Error(`cause ${secret}`);
    const err = new Error(`boom ${secret}`, { cause: causeErr });
    const agg = new AggregateError([err], `agg ${secret}`);
    const errRes = redactor.redactValueWithStatus(agg);
    assert.equal(errRes.ok, true);
    assert.equal(JSON.stringify(errRes.value).includes(secret), false);
    assert.ok(JSON.stringify(errRes.value).includes(REDACTED_MARKER));

    const urlRes = redactor.redactValueWithStatus(new URL('https://alice:topsecret@db.internal/x'));
    assert.equal(urlRes.value, `https://${REDACTED_MARKER}@db.internal/x`);

    const paramsRes = redactor.redactValueWithStatus(
      new URLSearchParams({ token: 'my-secret-value', page: '2' }),
      { profile: 'audit' },
    );
    assert.equal(String(paramsRes.value).includes('my-secret-value'), false);
    assert.ok(String(paramsRes.value).includes('page=2'));

    const d = new Date('2026-01-02T03:04:05.000Z');
    const dateRes = redactor.redactValueWithStatus({ d });
    assert.ok(/** @type {any} */ (dateRes.value).d instanceof Date);
    assert.equal(/** @type {any} */ (dateRes.value).d.toISOString(), d.toISOString());

    const cleanRe = /hello/i;
    const dirtyRe = new RegExp(secret);
    assert.equal(redactor.redactValueWithStatus(cleanRe).value, cleanRe);
    assert.equal(String(redactor.redactValueWithStatus(dirtyRe).value).includes(secret), false);

    const m = new Map([['password', 'secret-val'], ['note', `see ${secret}`]]);
    const mRes = redactor.redactValueWithStatus(m, { profile: 'audit', marker: '***' });
    assert.ok(mRes.value instanceof Map);
    assert.equal(mRes.value.get('password'), '***');
    assert.equal(mRes.value.get('note'), 'see ***');

    const s = new Set([`val=${secret}`, 'clean']);
    const sRes = redactor.redactValueWithStatus(s);
    assert.ok(sRes.value instanceof Set);
    assert.equal(sRes.value.has(`val=${REDACTED_MARKER}`), true);
    assert.equal(sRes.value.has('clean'), true);

    // Binary buffers: benign PNG stays untouched, secret-bearing buffer is redacted
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngRes = redactor.redactValueWithStatus(pngBytes);
    assert.equal(pngRes.value, pngBytes);
    const secretBuf = Buffer.from(`key=${secret}`, 'utf8');
    const secretBufRes = redactor.redactValueWithStatus(secretBuf);
    assert.ok(Buffer.isBuffer(secretBufRes.value));
    assert.equal(secretBufRes.value.toString('utf8'), `key=${REDACTED_MARKER}`);

    // Sensitive key rules spare numeric/boolean metadata and redact non-empty Buffer/string with options.marker
    const metaObj = redactor.redactValueWithStatus(
      { maxTokens: 4096, hasPassword: false, apiKey: Buffer.from('raw-bytes'), secret: 'abc' },
      { profile: 'audit', marker: '<MASK>' },
    );
    assert.deepEqual(metaObj.value, { maxTokens: 4096, hasPassword: false, apiKey: '<MASK>', secret: '<MASK>' });

    // Unknown class instances: clean preserved, dirty sanitized to plain object
    class CustomImage {
      constructor(label) {
        this.label = label;
      }
    }
    const cleanImg = new CustomImage('ok.png');
    const cleanImgRes = redactor.redactValueWithStatus(cleanImg);
    assert.equal(cleanImgRes.value, cleanImg);
    assert.ok(cleanImgRes.value instanceof CustomImage);

    const dirtyImg = new CustomImage(`img ${secret}`);
    const dirtyImgRes = redactor.redactValueWithStatus(dirtyImg);
    assert.equal(dirtyImgRes.value instanceof CustomImage, false);
    assert.deepEqual(dirtyImgRes.value, { label: `img ${REDACTED_MARKER}` });

    // Nested throwing getter propagates hadFailure = true and ok = false
    const nestedHostile = { okField: 'fine', inner: {} };
    Object.defineProperty(nestedHostile.inner, 'boom', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const hostileRes = redactor.redactValueWithStatus(nestedHostile);
    assert.equal(hostileRes.ok, false);
    assert.equal(hostileRes.hadFailure, true);
    assert.equal(/** @type {any} */ (hostileRes.value).inner.boom, REDACTION_FAILURE_TEXT);
  });
});
