import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { CONTROL_PREFIX, createControlHandler } from '../lib/http.js';
import { createControlState, registerTask, unregisterTask } from '../lib/state.js';

function makeReq({ method = 'GET', path = '/status', token = null, body = null } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = `${CONTROL_PREFIX}${path}`;
  req.headers = token === null ? {} : { authorization: `Bearer ${token}` };
  req.destroy = () => {};
  const chunks = body === null
    ? []
    : (Array.isArray(body) ? body : [Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')]);
  queueMicrotask(() => {
    for (const chunk of chunks) req.emit('data', chunk);
    req.emit('end');
  });
  return req;
}

function makeRes() {
  let status = 0;
  let headers = {};
  let headersSent = false;
  let payload = '';
  const res = {
    get headersSent() { return headersSent; },
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    writeHead(s, h = {}) {
      status = s;
      headersSent = true;
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
    },
    end(chunk = '') {
      headersSent = true;
      payload = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get status() { return status; },
    get headers() { return headers; },
    json() { return JSON.parse(payload); },
  };
  return res;
}

function makeCtx(services = {}) {
  const emitted = [];
  return {
    get: (key) => services[key],
    emit: (event, data) => emitted.push({ event, data }),
    emitted,
  };
}

test('createControlHandler fails closed on empty or invalid Bearer tokens', async () => {
  const state = createControlState();
  const ctx = makeCtx();

  // Empty configured token always returns 401 even when Authorization header is present
  const closedHandler = createControlHandler(ctx, state, { token: '' });
  const rEmpty = makeRes();
  await closedHandler(makeReq({ method: 'GET', path: '/status', token: '' }), rEmpty);
  assert.equal(rEmpty.status, 401);
  assert.deepEqual(rEmpty.json(), { ok: false, code: 'dshd/unauthorized' });

  const handler = createControlHandler(ctx, state, { token: 'secret-boot-token' });
  const rWrong = makeRes();
  await handler(makeReq({ method: 'GET', path: '/status', token: 'wrong-token' }), rWrong);
  assert.equal(rWrong.status, 401);
  assert.deepEqual(rWrong.json(), { ok: false, code: 'dshd/unauthorized' });

  const rMissing = makeRes();
  await handler(makeReq({ method: 'GET', path: '/status', token: null }), rMissing);
  assert.equal(rMissing.status, 401);
});

test('createControlHandler rejects invalid JSON (400) and payloads exceeding 64 KiB cap', async () => {
  const state = createControlState();
  const handler = createControlHandler(makeCtx(), state, { token: 'tok-1' });

  const rBadJson = makeRes();
  await handler(makeReq({ method: 'POST', path: '/acquire', token: 'tok-1', body: '{not-json' }), rBadJson);
  assert.equal(rBadJson.status, 400);
  assert.equal(rBadJson.json().code, 'dshd/bad-request');
  assert.equal(rBadJson.json().detail, 'invalid JSON body');

  const oversized = Buffer.alloc(64 * 1024 + 16, 0x61);
  const rTooLarge = makeRes();
  await handler(makeReq({ method: 'POST', path: '/acquire', token: 'tok-1', body: oversized }), rTooLarge);
  assert.equal(rTooLarge.status, 400);
  assert.equal(rTooLarge.json().code, 'dshd/bad-request');
  assert.equal(rTooLarge.json().detail, 'body too large');
});

test('createControlHandler handles acquire, cancel 409 mismatch, cancel 200 with event/onUnlock, 404, and 500 errors', async () => {
  const state = createControlState();
  let unlockCalls = 0;
  let throwOnInspect = false;
  const ctx = makeCtx({
    agents: { list: () => [] },
    jobs: { list: () => [] },
    whaleTasks: {
      available: true,
      inspect: () => {
        if (throwOnInspect) throw new Error('inspect_exploded');
        return [];
      },
    },
  });
  const handler = createControlHandler(ctx, state, {
    token: 'tok-2',
    onUnlock: () => { unlockCalls += 1; },
  });

  // Unknown op -> 404
  const r404 = makeRes();
  await handler(makeReq({ method: 'GET', path: '/unknown-op', token: 'tok-2' }), r404);
  assert.equal(r404.status, 404);
  assert.equal(r404.json().code, 'dshd/unknown-op');

  // Happy path: acquire lock
  const rAcq = makeRes();
  await handler(makeReq({
    method: 'POST',
    path: '/acquire',
    token: 'tok-2',
    body: JSON.stringify({ owner: 'updater', ttlMs: 30_000 }),
  }), rAcq);
  assert.equal(rAcq.status, 200);
  const acq = rAcq.json();
  assert.equal(acq.ok, true);
  assert.ok(acq.lockId);

  // Cancel with mismatched lockId/owner -> 409 and no event or unlock callback
  const rMismatch = makeRes();
  await handler(makeReq({
    method: 'POST',
    path: '/cancel',
    token: 'tok-2',
    body: JSON.stringify({ lockId: 'wrong-lock-id', owner: 'other-owner', reason: 'abort' }),
  }), rMismatch);
  assert.equal(rMismatch.status, 409);
  assert.deepEqual(rMismatch.json(), { ok: false, code: 'dshd/lock-mismatch' });
  assert.equal(ctx.emitted.length, 0);
  assert.equal(unlockCalls, 0);

  // Cancel with matching lockId & owner -> 200, emits dsh-task-control/cancel, calls onUnlock
  const rCancel = makeRes();
  await handler(makeReq({
    method: 'POST',
    path: '/cancel',
    token: 'tok-2',
    body: JSON.stringify({ lockId: acq.lockId, owner: 'updater', reason: 'user-cancelled' }),
  }), rCancel);
  assert.equal(rCancel.status, 200);
  assert.deepEqual(rCancel.json(), { ok: true, released: true });
  assert.equal(unlockCalls, 1);
  assert.deepEqual(ctx.emitted, [{
    event: 'dsh-task-control/cancel',
    data: { owner: 'updater', reason: 'user-cancelled' },
  }]);

  // 500 internal error handling
  throwOnInspect = true;
  const r500 = makeRes();
  await handler(makeReq({ method: 'GET', path: '/inspect', token: 'tok-2' }), r500);
  assert.equal(r500.status, 500);
  assert.equal(r500.json().code, 'dshd/internal');
  assert.equal(r500.json().detail, 'inspect_exploded');
});

test('inspect surfaces registered long-lived tasks and botsTaskControl fail-closed states', async () => {
  const state = createControlState();
  const reg = registerTask(state, 'dispatch-1', { kind: 'bot-worker', label: 'worker:1', owner: 'bot-a' });
  assert.equal(reg.accepted, true);
  let botsAvailable = true;
  const ctx = makeCtx({
    agents: { list: () => [] },
    jobs: { list: () => [] },
    botsTaskControl: {
      get available() { return botsAvailable; },
      inspect: () => [{ kind: 'bot-worker', id: 'dispatch-1', detail: 'running' }, { kind: 'bot-worker', id: 'dispatch-2', detail: 'running' }],
    },
  });
  const handler = createControlHandler(ctx, state, { token: 'tok-3' });

  const rOk = makeRes();
  await handler(makeReq({ method: 'GET', path: '/inspect', token: 'tok-3' }), rOk);
  assert.equal(rOk.status, 200);
  const okBody = rOk.json();
  assert.equal(okBody.coverage.botsTaskControl, 'ok');
  // dispatch-1 deduplicated between registeredTasks and botsTaskControl
  assert.equal(okBody.activeWork.filter((w) => w.kind === 'bot-worker').length, 2);

  botsAvailable = false;
  const rClosed = makeRes();
  await handler(makeReq({ method: 'GET', path: '/inspect', token: 'tok-3' }), rClosed);
  assert.equal(rClosed.status, 200);
  assert.equal(rClosed.json().coverage.botsTaskControl, 'unavailable');

  assert.equal(unregisterTask(state, 'dispatch-1'), true);
});
