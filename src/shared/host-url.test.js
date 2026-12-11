'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connectHost, formatConnectHost, parseOwnedHostUrl } = require('./host-url');
const {
  COMPILE_CACHE_FLUSH_DELAY_MS,
  flushCompileCacheSafe,
  scheduleCompileCacheFlush,
} = require('./compile-cache-flush');

test('host-url normalizes wildcard and IPv6 hosts consistently', () => {
  assert.equal(connectHost('0.0.0.0'), '127.0.0.1');
  assert.equal(connectHost('::'), '127.0.0.1');
  assert.equal(connectHost('[::]'), '127.0.0.1');
  assert.equal(connectHost('127.0.0.1'), '127.0.0.1');
  assert.equal(connectHost('::1'), '::1');

  assert.equal(formatConnectHost('0.0.0.0'), '127.0.0.1');
  assert.equal(formatConnectHost('::1'), '[::1]');
  assert.equal(formatConnectHost('[::1]'), '[::1]');

  assert.equal(parseOwnedHostUrl('http://127.0.0.1:3000/')?.toString(), 'http://127.0.0.1:3000/');
  assert.equal(parseOwnedHostUrl('http://[::1]:3000/')?.toString(), 'http://[::1]:3000/');
  assert.equal(parseOwnedHostUrl('http://127.0.0.1:3000/', '127.0.0.1')?.port, '3000');
  assert.equal(parseOwnedHostUrl('http://0.0.0.0:3000/'), null);
  assert.equal(parseOwnedHostUrl('ws://127.0.0.1:3000/'), null);
  assert.equal(parseOwnedHostUrl('http://example.com:3000/', '127.0.0.1'), null);
  assert.equal(parseOwnedHostUrl('http://127.0.0.1/'), null);
});

test('compile-cache-flush schedules unref timer with shared delay and ignores flush errors', async () => {
  assert.equal(COMPILE_CACHE_FLUSH_DELAY_MS, 1500);
  assert.doesNotThrow(() => flushCompileCacheSafe({ flushCompileCache() { throw new Error('boom'); } }));
  assert.equal(scheduleCompileCacheFlush(10, {}), null);

  let flushed = 0;
  const timer = scheduleCompileCacheFlush(5, {
    flushCompileCache() {
      flushed += 1;
    },
  });
  assert.ok(timer);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(flushed, 1);
});
