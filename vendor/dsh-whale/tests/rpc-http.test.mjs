import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildBotsHttpHandler } from '../lib/bots/rpc-http.js';

function makeReq({ method = 'POST', url = '/dsh-bots/rpc', headers = {}, body = null } = {}) {
  const chunks = body === null
    ? []
    : (Array.isArray(body) ? body : [Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')]);
  let destroyed = false;
  return {
    method,
    url,
    headers,
    get destroyed() { return destroyed; },
    destroy() { destroyed = true; },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        if (destroyed) return;
        yield chunk;
      }
    },
  };
}

function makeRes() {
  let status = 0;
  let headers = {};
  let body = Buffer.alloc(0);
  return {
    writeHead(s, h = {}) {
      status = s;
      headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk = '') {
      body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    },
    get status() { return status; },
    get headers() { return headers; },
    get text() { return body.toString('utf8'); },
    json() { return JSON.parse(body.toString('utf8')); },
  };
}

function makeRuntime({ botsEnabled = true, verifyResult = null, ingestResult = null, ingestError = null, ipRateResult = null } = {}) {
  const sseCalls = [];
  const ingested = [];
  return {
    botsService: { getGlobalSettings: () => ({ botsEnabled }) },
    eventBus: {
      handleStream: (req, res) => {
        sseCalls.push(req.url);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('');
      },
    },
    connectorsService: {
      ...(ipRateResult ? { checkWebhookIpRateLimit: (ip) => (typeof ipRateResult === 'function' ? ipRateResult(ip) : ipRateResult) } : {}),
      verifyInboundWebhook: (args) => (typeof verifyResult === 'function' ? verifyResult(args) : verifyResult),
    },
    automationsService: {
      ingestWebhook: async (args) => {
        ingested.push(args);
        if (ingestError) throw ingestError;
        return ingestResult ?? { matched: 1, dispatches: ['d-1'] };
      },
    },
    sseCalls,
    ingested,
  };
}

test('buildBotsHttpHandler enforces owner auth, disabled-bot allowlist, 415 content type, 400 invalid JSON, and 413 body cap', async () => {
  let botsEnabled = false;
  const runtime = makeRuntime({ botsEnabled: false });
  runtime.botsService.getGlobalSettings = () => ({ botsEnabled });
  const { handler } = buildBotsHttpHandler(runtime, {
    'bots.list': () => ['bot-1'],
    'bots.create': (p) => ({ created: p.name }),
  });

  // 1. Missing peer -> 401; non-owner peer -> 403
  const r401 = makeRes();
  await handler(makeReq(), r401);
  assert.equal(r401.status, 401);
  assert.equal(r401.text, 'unauthorized');

  const r403 = makeRes();
  await handler(makeReq(), r403, { principal: { kind: 'guest' } });
  assert.equal(r403.status, 403);
  assert.equal(r403.text, 'forbidden');

  const ownerPeer = { principal: { kind: 'owner' } };

  // 2. Unknown route -> 404; SSE stream delegates to eventBus
  const r404 = makeRes();
  await handler(makeReq({ method: 'GET', url: '/dsh-bots/nope' }), r404, ownerPeer);
  assert.equal(r404.status, 404);

  const rSse = makeRes();
  await handler(makeReq({ method: 'GET', url: '/dsh-bots/events' }), rSse, ownerPeer);
  assert.equal(rSse.status, 200);
  assert.deepEqual(runtime.sseCalls, ['/dsh-bots/events']);

  // 3. Non-JSON Content-Type -> 415
  const r415 = makeRes();
  await handler(makeReq({ headers: { 'content-type': 'text/plain' }, body: '{}' }), r415, ownerPeer);
  assert.equal(r415.status, 415);
  assert.equal(r415.json().error.code, 'unsupported_media_type');

  // 4. Invalid JSON -> 400
  const r400 = makeRes();
  await handler(makeReq({ headers: { 'content-type': 'application/json' }, body: '{bad-json' }), r400, ownerPeer);
  assert.equal(r400.status, 400);
  assert.equal(r400.json().error.code, 'invalid_json');

  // 5. Declared content-length > 4 MiB -> 413; streamed overflow > 4 MiB -> 413 + req.destroy()
  const r413Header = makeRes();
  await handler(makeReq({
    headers: { 'content-type': 'application/json', 'content-length': String(4 * 1024 * 1024 + 1) },
    body: '{}',
  }), r413Header, ownerPeer);
  assert.equal(r413Header.status, 413);
  assert.equal(r413Header.json().error.code, 'payload_too_large');

  const bigReq = makeReq({
    headers: { 'content-type': 'application/json' },
    body: [Buffer.alloc(2 * 1024 * 1024, 0x61), Buffer.alloc(2 * 1024 * 1024 + 10, 0x61)],
  });
  const r413Stream = makeRes();
  await handler(bigReq, r413Stream, ownerPeer);
  assert.equal(r413Stream.status, 413);
  assert.equal(bigReq.destroyed, true);

  // 6. Disabled-bot allowlist: bots.list succeeds, bots.create rejected with bots_disabled, unknown rejected
  const rAllowed = makeRes();
  await handler(makeReq({
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ method: 'bots.list' }),
  }), rAllowed, ownerPeer);
  assert.equal(rAllowed.status, 200);
  assert.deepEqual(rAllowed.json(), { ok: true, result: ['bot-1'] });

  const rBlocked = makeRes();
  await handler(makeReq({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'bots.create', params: { name: 'A' } }),
  }), rBlocked, ownerPeer);
  assert.equal(rBlocked.status, 200);
  assert.equal(rBlocked.json().ok, false);
  assert.equal(rBlocked.json().error.code, 'bots_disabled');

  botsEnabled = true;
  const rCreated = makeRes();
  await handler(makeReq({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'bots.create', params: { name: 'Alpha' } }),
  }), rCreated, ownerPeer);
  assert.deepEqual(rCreated.json(), { ok: true, result: { created: 'Alpha' } });

  const rUnknown = makeRes();
  await handler(makeReq({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'bots.nonexistent' }),
  }), rUnknown, ownerPeer);
  assert.equal(rUnknown.json().error.code, 'unknown_method');
});

test('buildBotsHttpHandler serves valid mascot assets and rejects path traversal or unknown filenames', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-rpc-mascots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'W1.svg'), '<svg></svg>', 'utf8');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'top-secret', 'utf8');

  const { handler } = buildBotsHttpHandler(makeRuntime(), {}, { mascotsDir: dir });

  const okRes = makeRes();
  await handler(makeReq({ method: 'GET', url: '/dsh-bots/assets/mascots/W1.svg' }), okRes);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['content-type'], 'image/svg+xml; charset=utf-8');
  assert.equal(okRes.text, '<svg></svg>');

  const unauthTraversal = makeRes();
  await handler(makeReq({ method: 'GET', url: '/dsh-bots/assets/mascots/../secret.txt' }), unauthTraversal);
  assert.equal(unauthTraversal.status, 401);

  const authTraversal = makeRes();
  await handler(makeReq({ method: 'GET', url: '/dsh-bots/assets/mascots/../secret.txt' }), authTraversal, { principal: { kind: 'owner' } });
  assert.equal(authTraversal.status, 404);

  for (const badPath of [
    '/dsh-bots/assets/mascots/..%2Fsecret.txt',
    '/dsh-bots/assets/mascots/secret.txt',
    '/dsh-bots/assets/mascots/W9.svg',
  ]) {
    const res = makeRes();
    await handler(makeReq({ method: 'GET', url: badPath }), res);
    assert.equal(res.status, 404, `expected 404 for ${badPath}`);
  }
});

test('buildBotsHttpHandler handles inbound HMAC webhook verification, deduplication, dispatch, and failure paths', async () => {
  // 1. Malformed webhook ID -> 400; bots disabled -> 503
  const disabledHandler = buildBotsHttpHandler(makeRuntime({ botsEnabled: false }), {}).handler;
  const rMalformed = makeRes();
  await disabledHandler(makeReq({ method: 'POST', url: '/dsh-bots/webhooks/%E0%A4%A' }), rMalformed);
  assert.equal(rMalformed.status, 400);
  assert.equal(rMalformed.json().error.code, 'invalid_webhook_id');

  const r503 = makeRes();
  await disabledHandler(makeReq({ method: 'POST', url: '/dsh-bots/webhooks/wh-1' }), r503);
  assert.equal(r503.status, 503);
  assert.equal(r503.json().error.code, 'bots_disabled');

  // 2. Duplicate event deduplicates with 200 via transactional ingestWebhook
  const dupRuntime = makeRuntime({
    verifyResult: {
      ok: true,
      webhookId: 'wh-1',
      automationId: 'auto-1',
      botId: 'bot-1',
      eventId: 'ev-1',
      signatureTs: 1700000000,
      payloadSha256: 'sha-1',
    },
    ingestResult: { duplicate: true, event: { id: 'ev-1' } },
  });
  const dupHandler = buildBotsHttpHandler(dupRuntime, {}).handler;
  const rDup = makeRes();
  await dupHandler(makeReq({
    method: 'POST',
    url: '/dsh-bots/webhooks/wh-1',
    headers: { 'x-whale-event-id': 'ev-1' },
    body: '{"hello":"world"}',
  }), rDup);
  assert.equal(rDup.status, 200);
  assert.equal(rDup.json().deduplicated, true);
  assert.equal(rDup.json().duplicate, true);
  assert.equal(dupRuntime.ingested.length, 1);

  // 2b. EventId reused with different payload digest returns 409 payload_conflict
  const conflictRuntime = makeRuntime({
    verifyResult: {
      ok: true,
      webhookId: 'wh-1',
      automationId: 'auto-1',
      botId: 'bot-1',
      eventId: 'ev-1',
      signatureTs: 1700000000,
      payloadSha256: 'sha-2',
    },
    ingestResult: {
      conflict: true,
      status: 409,
      code: 'payload_conflict',
      expectedPayloadSha256: 'sha-1',
      receivedPayloadSha256: 'sha-2',
    },
  });
  const rConflict = makeRes();
  await buildBotsHttpHandler(conflictRuntime, {}).handler(makeReq({
    method: 'POST',
    url: '/dsh-bots/webhooks/wh-1',
    body: '{"hello":"changed"}',
  }), rConflict);
  assert.equal(rConflict.status, 409);
  assert.equal(rConflict.json().conflict, true);
  assert.equal(rConflict.json().error.code, 'payload_conflict');

  // 3. Invalid HMAC signature / rate-limit forwards status and retry-after header
  const rejRuntime = makeRuntime({
    verifyResult: { ok: false, status: 429, code: 'rate_limited', error: 'slow down', retryAfterSec: 30 },
  });
  const rRej = makeRes();
  await buildBotsHttpHandler(rejRuntime, {}).handler(makeReq({
    method: 'POST',
    url: '/dsh-bots/webhooks/wh-1',
    body: '{}',
  }), rRej);
  assert.equal(rRej.status, 429);
  assert.equal(rRej.headers['retry-after'], '30');

  // 3b. Pre-body IP rate limit rejects with 429 and retry-after
  const ipRateRuntime = makeRuntime({
    ipRateResult: { allowed: false, retryAfterSec: 15 },
  });
  const rIpRate = makeRes();
  await buildBotsHttpHandler(ipRateRuntime, {}).handler(makeReq({
    method: 'POST',
    url: '/dsh-bots/webhooks/wh-1',
    body: '{}',
  }), rIpRate);
  assert.equal(rIpRate.status, 429);
  assert.equal(rIpRate.headers['retry-after'], '15');

  // 4. Verified webhook dispatches via ingestWebhook
  const okRuntime = makeRuntime({
    verifyResult: {
      ok: true,
      webhookId: 'wh-1',
      automationId: 'auto-1',
      botId: 'bot-1',
      eventId: 'ev-2',
      signatureTs: 1700000001,
      payloadSha256: 'sha-ok',
    },
  });
  const rOk = makeRes();
  await buildBotsHttpHandler(okRuntime, {}).handler(makeReq({
    method: 'POST',
    url: '/dsh-bots/webhooks/wh-1',
    body: JSON.stringify({ event: 'push' }),
  }), rOk);
  assert.equal(rOk.status, 200);
  assert.equal(rOk.json().duplicate, false);
  assert.equal(okRuntime.ingested.length, 1);
  assert.deepEqual(okRuntime.ingested[0].payload, { event: 'push' });
  assert.equal(okRuntime.ingested[0].payloadSha256, 'sha-ok');

  // 5. Dispatch error returns 500 with webhook_dispatch_failed
  const errRuntime = makeRuntime({
    verifyResult: {
      ok: true,
      webhookId: 'wh-1',
      automationId: 'auto-1',
      botId: 'bot-1',
      eventId: 'ev-3',
      signatureTs: 1700000002,
      payloadSha256: 'sha-err',
    },
    ingestError: new Error('downstream_failed'),
  });
  const rErr = makeRes();
  await buildBotsHttpHandler(errRuntime, {}).handler(makeReq({
    method: 'POST',
    url: '/dsh-bots/webhooks/wh-1',
    body: 'plain-text-payload',
  }), rErr);
  assert.equal(rErr.status, 500);
  assert.equal(rErr.json().error.code, 'webhook_dispatch_failed');
});
