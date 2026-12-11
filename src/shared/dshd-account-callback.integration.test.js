'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { createServer } = require('node:https');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { forwardHostRpc } = require('./dshd-host-tunnel.js');
const { prerequisiteSkip, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');

// Minimal self-signed ECDSA P-256 localhost certificate helper for this integration test.
function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let rest = length; rest > 0; rest >>>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...parts) {
  return der(0x30, Buffer.concat(parts));
}

function derInteger(value) {
  let content = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  let start = 0;
  while (start < content.length - 1 && content[start] === 0x00 && !(content[start + 1] & 0x80)) start += 1;
  content = content.subarray(start);
  if (content.length === 0 || content[0] & 0x80) content = Buffer.concat([Buffer.from([0x00]), content]);
  return der(0x02, content);
}

function derOid(dotted) {
  const arcs = dotted.split('.').map(Number);
  const bytes = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const chunk = [];
    let rest = arc;
    do {
      chunk.unshift(rest & 0x7f);
      rest = Math.floor(rest / 128);
    } while (rest > 0);
    for (let i = 0; i < chunk.length - 1; i += 1) chunk[i] |= 0x80;
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const text = pad(date.getUTCFullYear() % 100)
    + pad(date.getUTCMonth() + 1)
    + pad(date.getUTCDate())
    + pad(date.getUTCHours())
    + pad(date.getUTCMinutes())
    + pad(date.getUTCSeconds())
    + 'Z';
  return der(0x17, Buffer.from(text, 'ascii'));
}

function generateLocalhostTls() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const serial = randomBytes(12);
  serial[0] &= 0x7f;
  const algorithm = derSequence(derOid('1.2.840.10045.4.3.2'));
  const name = derSequence(der(0x31, derSequence(derOid('2.5.4.3'), der(0x0c, Buffer.from('localhost', 'utf8')))));
  const now = Date.now();
  const san = derSequence(
    der(0x82, Buffer.from('localhost', 'ascii')),
    der(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const extensions = derSequence(
    derSequence(derOid('2.5.29.19'), der(0x04, derSequence())),
    derSequence(derOid('2.5.29.37'), der(0x04, derSequence(derOid('1.3.6.1.5.5.7.3.1')))),
    derSequence(derOid('2.5.29.17'), der(0x04, san)),
  );
  const tbs = derSequence(
    der(0xa0, derInteger(2)),
    derInteger(serial),
    algorithm,
    name,
    derSequence(derUtcTime(new Date(now - 24 * 60 * 60 * 1000)), derUtcTime(new Date(now + 24 * 60 * 60 * 1000))),
    name,
    spki,
    der(0xa3, extensions),
  );
  const signature = sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const certDer = derSequence(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  const body = certDer.toString('base64').replace(/(.{64})/g, '$1\n').trimEnd();
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
  };
}

// A prepared checkout may be supplied for a local probe; CI uses its own built vendor artifacts.
const harnessRoot = path.resolve(process.env.DSH_ACCOUNT_INTEGRATION_ROOT || path.join(__dirname, '../../vendor/deepseek-harness'));
const VENDOR_RUNNABLE = [
  'packages/account/deepseek-account/lib/index.js',
  'packages/credentials/credentials-local/lib/index.js',
  'packages/credentials/authorization/lib/index.js',
  'packages/credentials/credentials/lib/index.js',
  'packages/host/webserver/lib/index.js',
  'packages/account/deepseek-account/node_modules',
].every(relative => existsSync(path.join(harnessRoot, relative)));
const VENDOR_HINT = 'Harness account dist/dependencies missing (prepare vendor artifacts before this integration check)';
const VENDOR = { ok: VENDOR_RUNNABLE, reason: VENDOR_HINT };
// node --test isolates files in child processes; keep this file serial while its fixture owns the trusted dispatcher.
const options = { skip: prerequisiteSkip(VENDOR), timeout: 30_000, concurrency: false };

async function fixture(t, attemptTimeoutMs = 5_000) {
  const load = (relative) => import(pathToFileURL(path.join(harnessRoot, relative)).href);
  const resolver = createRequire(path.join(harnessRoot, 'packages/account/deepseek-account/package.json'));
  const [cordis, accountModule, credentialsModule, authorizationModule, webModule, keys] = await Promise.all([
    import(pathToFileURL(resolver.resolve('@deepseek-ai/cordis')).href),
    load('packages/account/deepseek-account/lib/index.js'),
    load('packages/credentials/credentials-local/lib/index.js'),
    load('packages/credentials/authorization/lib/index.js'),
    load('packages/host/webserver/lib/index.js'),
    load('packages/credentials/credentials/lib/index.js'),
  ]);
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-native-callback-integration-'));
  const material = generateLocalhostTls();
  // The provider requests Platform through global fetch. undici is no longer an
  // importable Harness dependency, so the CA-trusting dispatcher is installed
  // through bundled undici's global-dispatcher symbol (its setGlobalDispatcher).
  const dispatcherSymbol = Symbol.for('undici.globalDispatcher.1');
  await fetch('http://127.0.0.1:1/', { signal: AbortSignal.timeout(1_000) }).catch(() => undefined);
  const previousDispatcher = globalThis[dispatcherSymbol];
  const GlobalAgent = previousDispatcher?.constructor;
  assert.ok(GlobalAgent, 'bundled undici dispatcher unavailable');
  const dispatcher = new GlobalAgent({ connect: { ca: material.cert } });
  globalThis[dispatcherSymbol] = dispatcher;
  const requests = [];
  const serverErrors = [];
  let initialization;
  let refuseExchange = false;
  const token = `dsh_mock_bridge_${randomUUID()}`;
  let origin;
  const server = createServer({ key: material.key, cert: material.cert }, (req, res) => {
    void (async () => {
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text || '{}');
      const method = req.url.split('/').pop();
      requests.push({ method, body });
      assert.equal(req.method, 'POST');
      let value;
      if (method === 'auth_init') {
        assert.equal(body.code_challenge_method, 'S256');
        assert.match(body.code_challenge, /^[A-Za-z0-9_-]{43}$/);
        assert.match(body.state, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(body.code_verifier, undefined);
        assert.equal(body.login_source, 'web');
        initialization = body;
        value = { authorize_url: `${origin}/dsh/authorize?authorize_id=bridge-test`, authorize_id: 'bridge-test', expires_in: 600 };
      } else if (method === 'auth_exchange' || method === 'auth_cancel') {
        assert.ok(initialization);
        const derived = createHash('sha256').update(body.code_verifier).digest('base64url');
        assert.equal(derived, initialization.code_challenge);
        if (method === 'auth_exchange') {
          assert.equal(body.redirect_uri, initialization.redirect_uri);
          assert.equal(body.code, 'test-authorization-code');
          assert.match(body.device_id, /^[0-9a-f-]{36}$/);
          if (refuseExchange) {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0, data: { biz_code: 17, biz_data: null } }));
            return;
          }
          value = { token, authorized_url: `${origin}/dsh/authorized?result=bridge-test`, user: null };
        } else value = null;
      } else throw new Error('Unexpected temporary platform route');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: value } }));
    })().catch(error => { serverErrors.push(error); res.writeHead(500).end(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `https://127.0.0.1:${server.address().port}`;
  const ctx = new cordis.Context();
  const fibers = [];
  t.after(async () => {
    for (const fiber of fibers.reverse()) await fiber.dispose();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    globalThis[dispatcherSymbol] = previousDispatcher;
    await dispatcher.close();
    assert.equal(home.startsWith(path.join(tmpdir(), 'dsh-native-callback-integration-')), true);
    await rm(home, { recursive: true, force: true });
    assert.deepEqual(serverErrors, []);
  });
  async function plugin(type, config) { const fiber = ctx.plugin(type, config); fibers.push(fiber); await fiber; }
  await plugin(webModule.default, { host: '127.0.0.1', port: 0 });
  await plugin(credentialsModule.LocalCredentialProvider, { path: path.join(home, 'credentials.yaml'), watch: false });
  await plugin(authorizationModule.default);
  await plugin(accountModule.DeepSeekAccount, { platformOrigin: origin, attemptTimeoutMs, requestTimeoutMs: 3_000, logoutRetryDelayMs: 1 });
  const account = ctx.deepseekAccount;
  const key = keys.credentialKey('deepseek-account-platform', 'default');
  const callbackOrigin = ctx.webServer.getOrigin();
  async function wait(phase) {
    const limit = AbortSignal.timeout(4_000);
    for await (const update of account.watch(limit)) if (update.state.attempt?.phase === phase) return update.state;
    throw new Error(`Missing account phase ${phase}`);
  }
  return {
    account, ctx, key, home, requests, token, origin, wait,
    initialization: () => initialization,
    refuseExchange: () => { refuseExchange = true; },
    async start() {
      await account.startSignIn({ version: '0.3.11', locale: 'en', timezoneOffsetSeconds: 0 }, callbackOrigin, 'web');
      return wait('waiting-browser');
    },
    complete(state = initialization.state) {
      return forwardHostRpc({ origin: callbackOrigin, method: 'account.completeSignIn',
        payload: { args: { code: 'test-authorization-code', state } }, signal: AbortSignal.timeout(4_000) });
    },
  };
}

test('native virtual callback rejects wrong state then commits the real provider grant before reporting its 302', options, async t => {
  requirePrerequisite(t, VENDOR);
  const f = await fixture(t);
  await f.start();
  const wrong = await f.complete('wrong-state');
  assert.equal(wrong.ok, false);
  assert.equal(await f.ctx.credentials.readRecord(f.key), undefined);
  assert.equal(f.requests.filter(r => r.method === 'auth_exchange').length, 0);
  assert.equal((await f.account.getState()).attempt.phase, 'waiting-browser');
  const result = await f.complete();
  assert.equal(result.ok, true);
  assert.equal(result.value.completed, true);
  const completion = new URL(result.value.completionUrl);
  assert.equal(completion.origin, f.origin);
  assert.equal(completion.pathname, '/dsh/authorized');
  assert.equal(completion.searchParams.get('login_source'), 'web');
  assert.equal((await f.account.getState()).status, 'credential-stored');
  const stored = await f.ctx.credentials.readRecord(f.key);
  assert.equal(stored.kind, 'grant');
  assert.equal(stored.payload.token, f.token);
  assert.equal(stored.payload.issuer, f.origin);
  assert.equal((await readFile(path.join(f.home, 'credentials.yaml'), 'utf8')).includes(f.token), true);
  assert.equal(f.requests.filter(r => r.method === 'auth_exchange').length, 1);
  assert.equal(JSON.stringify(result).includes(f.token), false);
  const duplicate = await f.complete();
  assert.equal(duplicate.ok, false);
  assert.equal(f.requests.filter(r => r.method === 'auth_exchange').length, 1);
});

test('native virtual callback cannot authorize after the actual provider attempt is cancelled', options, async t => {
  requirePrerequisite(t, VENDOR);
  const f = await fixture(t);
  const waiting = await f.start();
  const cancelled = await f.account.cancelSignIn(waiting.attempt.id);
  assert.equal(cancelled.attempt.phase, 'cancelled');
  assert.equal((await f.complete()).ok, false);
  assert.equal(await f.ctx.credentials.readRecord(f.key), undefined);
  assert.equal(f.requests.filter(r => r.method === 'auth_exchange').length, 0);
});

test('native virtual callback cannot authorize after the actual provider deadline expires', options, async t => {
  requirePrerequisite(t, VENDOR);
  const f = await fixture(t, 400);
  await f.start();
  await f.wait('expired');
  assert.equal((await f.complete()).ok, false);
  assert.equal(await f.ctx.credentials.readRecord(f.key), undefined);
  assert.equal(f.requests.filter(r => r.method === 'auth_exchange').length, 0);
});

test('platform exchange refusal travels through the real callback and cannot persist a grant', options, async t => {
  requirePrerequisite(t, VENDOR);
  const f = await fixture(t);
  await f.start();
  f.refuseExchange();
  const response = await f.complete();
  assert.equal(response.ok, false);
  assert.equal((await f.account.getState()).status, 'signed-out');
  assert.equal((await f.account.getState()).attempt.phase, 'failed');
  assert.equal(await f.ctx.credentials.readRecord(f.key), undefined);
  assert.equal(f.requests.filter(r => r.method === 'auth_exchange').length, 1);
});
