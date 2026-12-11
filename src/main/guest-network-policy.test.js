'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { URL } = require('node:url');
const { FRAME_RESOURCE_TYPES, isBlockedControlUrl } = require('./guest-network-policy');

test('FRAME_RESOURCE_TYPES covers mainFrame and subFrame only', () => {
  assert.deepEqual([...FRAME_RESOURCE_TYPES].sort(), ['mainFrame', 'subFrame']);
});

test('isBlockedControlUrl blocks loopback aliases sharing the control port', () => {
  const options = { blockedOrigins: ['http://127.0.0.1:4123'] };
  for (const url of [
    'http://localhost:4123/api/ping',
    'http://LOCALHOST.:4123/api/ping',
    'http://sub.localhost:4123/api/ping',
    'http://a.b.localhost.:4123/api/ping',
    'http://127.0.0.1:4123/',
    'http://127.0.0.2:4123/',
    'http://127.255.255.254:4123/',
    'http://0.0.0.0:4123/',
    'http://[::1]:4123/',
    'http://[::]:4123/',
    'http://[0:0:0:0:0:0:0:1]:4123/',
    'http://[0:0:0:0:0:0:0:0]:4123/',
    'http://[::ffff:127.0.0.1]:4123/',
    'http://[::ffff:127.0.1.2]:4123/',
    'http://[::ffff:7f00:1]:4123/',
    'http://[::ffff:0.0.0.0]:4123/',
    'http://[::ffff:0:0]:4123/',
  ]) {
    assert.equal(isBlockedControlUrl(new URL(url), options), true, `expected ${url} to be blocked`);
  }
});

test('isBlockedControlUrl allows non-loopback hosts even on the same port as a loopback control origin', () => {
  const options = { blockedOrigins: ['http://127.0.0.1:4123'] };
  for (const url of [
    'http://128.0.0.1:4123/',
    'http://192.168.1.1:4123/',
    'http://10.0.0.1:4123/',
    'http://example.com:4123/',
    'http://localhost.example.com:4123/',
    'http://[::2]:4123/',
    'http://[::ffff:192.168.1.1]:4123/',
  ]) {
    assert.equal(isBlockedControlUrl(new URL(url), options), false, `expected ${url} to be allowed`);
  }
});

test('isBlockedControlUrl matches default and explicit ports across http/ws and https/wss', () => {
  assert.equal(
    isBlockedControlUrl(new URL('http://localhost/path'), { blockedOrigins: ['http://127.0.0.1:80'] }),
    true,
  );
  assert.equal(
    isBlockedControlUrl(new URL('ws://localhost/socket'), { blockedOrigins: ['http://127.0.0.1:80'] }),
    true,
  );
  assert.equal(
    isBlockedControlUrl(new URL('https://localhost/path'), { blockedOrigins: ['https://127.0.0.1:443'] }),
    true,
  );
  assert.equal(
    isBlockedControlUrl(new URL('wss://localhost/socket'), { blockedOrigins: ['https://127.0.0.1:443'] }),
    true,
  );

  // Mismatched ports or schemes with different effective ports must not match.
  assert.equal(
    isBlockedControlUrl(new URL('http://localhost:4124/'), { blockedOrigins: ['http://127.0.0.1:4123'] }),
    false,
  );
  assert.equal(
    isBlockedControlUrl(new URL('https://localhost/'), { blockedOrigins: ['http://127.0.0.1'] }),
    false,
  );
  assert.equal(
    isBlockedControlUrl(new URL('http://localhost/'), { blockedOrigins: ['https://127.0.0.1'] }),
    false,
  );
  assert.equal(
    isBlockedControlUrl(new URL('ftp://localhost/file'), { blockedOrigins: ['http://127.0.0.1'] }),
    false,
  );
});

test('isBlockedControlUrl matches exact non-loopback control origins without treating loopback as equivalent', () => {
  const options = { blockedOrigins: ['https://control.example.com:8443'] };
  assert.equal(isBlockedControlUrl(new URL('https://control.example.com:8443/v1'), options), true);
  assert.equal(isBlockedControlUrl(new URL('https://CONTROL.EXAMPLE.COM.:8443/v1'), options), true);
  assert.equal(isBlockedControlUrl(new URL('https://other.example.com:8443/v1'), options), false);
  assert.equal(isBlockedControlUrl(new URL('https://control.example.com:9443/v1'), options), false);
  assert.equal(isBlockedControlUrl(new URL('https://127.0.0.1:8443/v1'), options), false);
});

test('isBlockedControlUrl ignores invalid candidate origins and supports getHarnessOrigin', () => {
  assert.equal(
    isBlockedControlUrl(new URL('http://127.0.0.1:5000/'), {
      blockedOrigins: ['', '   ', 'not-a-url', 'http://[::1'],
    }),
    false,
  );
  assert.equal(
    isBlockedControlUrl(new URL('http://localhost:5555/api'), {
      getHarnessOrigin: () => 'http://127.0.0.1:5555',
    }),
    true,
  );
  assert.equal(
    isBlockedControlUrl(new URL('http://localhost:5555/api'), {
      getHarnessOrigin: () => '',
    }),
    false,
  );
  assert.equal(isBlockedControlUrl(new URL('https://example.com/')), false);
});
