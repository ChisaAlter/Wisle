import assert from 'node:assert/strict';
import test from 'node:test';

import { createPlatformHandler, PLATFORM_PREFIX } from '../lib/http.js';

function makeRes() {
  let status = 0;
  let headers = {};
  let body = '';
  return {
    writeHead(s, h = {}) {
      status = s;
      headers = h;
    },
    end(chunk = '') {
      body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get status() { return status; },
    get headers() { return headers; },
    json() { return JSON.parse(body); },
  };
}

test('createPlatformHandler fails closed with 401 on empty, missing, or wrong Bearer token', async () => {
  let readCalls = 0;
  const closedHandler = createPlatformHandler({
    token: '',
    read: async () => { readCalls += 1; return { userId: 'u1' }; },
  });

  const rEmpty = makeRes();
  await closedHandler({
    method: 'GET',
    url: `${PLATFORM_PREFIX}/session`,
    headers: { authorization: 'Bearer ' },
  }, rEmpty);
  assert.equal(rEmpty.status, 401);
  assert.deepEqual(rEmpty.json(), { error: 'unauthorized' });
  assert.equal(readCalls, 0);

  const handler = createPlatformHandler({
    token: 'platform-boot-token',
    read: async () => { readCalls += 1; return { userId: 'u1' }; },
  });

  const rMissing = makeRes();
  await handler({ method: 'GET', url: `${PLATFORM_PREFIX}/session`, headers: {} }, rMissing);
  assert.equal(rMissing.status, 401);

  const rWrong = makeRes();
  await handler({
    method: 'GET',
    url: `${PLATFORM_PREFIX}/session`,
    headers: { authorization: 'Bearer wrong' },
  }, rWrong);
  assert.equal(rWrong.status, 401);
  assert.equal(readCalls, 0);
});

test('createPlatformHandler returns 404 for non-GET or wrong path, 200 on happy path, and 500 on reader error', async () => {
  const sessionPayload = { accountId: 'acc-1', cookies: [{ name: 'sid', value: 'v1' }] };
  let shouldThrow = false;
  const handler = createPlatformHandler({
    token: 'valid-token',
    read: async () => {
      if (shouldThrow) throw new Error('disk_corrupt');
      return sessionPayload;
    },
  });

  // Non-GET -> 404
  const rPost = makeRes();
  await handler({
    method: 'POST',
    url: `${PLATFORM_PREFIX}/session`,
    headers: { authorization: 'Bearer valid-token' },
  }, rPost);
  assert.equal(rPost.status, 404);
  assert.deepEqual(rPost.json(), { error: 'not-found' });

  // Wrong path -> 404
  const rWrongPath = makeRes();
  await handler({
    method: 'GET',
    url: `${PLATFORM_PREFIX}/other`,
    headers: { authorization: 'Bearer valid-token' },
  }, rWrongPath);
  assert.equal(rWrongPath.status, 404);
  assert.deepEqual(rWrongPath.json(), { error: 'not-found' });

  // Happy path -> 200 with session payload
  const rOk = makeRes();
  await handler({
    method: 'GET',
    url: `${PLATFORM_PREFIX}/session`,
    headers: { authorization: 'Bearer valid-token' },
  }, rOk);
  assert.equal(rOk.status, 200);
  assert.deepEqual(rOk.json(), { session: sessionPayload });

  // Reader error -> 500 without leaking raw internal error
  shouldThrow = true;
  const r500 = makeRes();
  await handler({
    method: 'GET',
    url: `${PLATFORM_PREFIX}/session`,
    headers: { authorization: 'Bearer valid-token' },
  }, r500);
  assert.equal(r500.status, 500);
  assert.deepEqual(r500.json(), { error: 'platform-session-failed' });
});
