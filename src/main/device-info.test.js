'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const test = require('node:test');
const { readDeviceInfo } = require('./device-info');

test('readDeviceInfo formats platform, os, app_arch, cpu, and memory_gib in order', () => {
  const info = readDeviceInfo({
    platform: 'win32',
    arch: 'x64',
    getSystemVersion: () => '10.0.22631',
    cpus: () => [{ model: 'AMD Ryzen 9 7950X' }, { model: 'AMD Ryzen 9 7950X' }],
    totalmem: () => 32 * 1024 ** 3,
  });

  assert.equal(
    info,
    'platform=win32; os=10.0.22631; app_arch=x64; cpu=AMD Ryzen 9 7950X; memory_gib=32.0',
  );
});

test('readDeviceInfo omits missing or empty os and cpu fields without disturbing other fields', () => {
  const info = readDeviceInfo({
    platform: 'darwin',
    arch: 'arm64',
    getSystemVersion: () => '',
    cpus: () => [],
    totalmem: () => 16.5 * 1024 ** 3,
  });

  assert.equal(info, 'platform=darwin; app_arch=arm64; memory_gib=16.5');

  const undefinedSources = readDeviceInfo({
    platform: 'linux',
    arch: 'x64',
    getSystemVersion: () => undefined,
    cpus: () => [{ model: '' }],
    totalmem: () => 8 * 1024 ** 3,
  });

  assert.equal(undefinedSources, 'platform=linux; app_arch=x64; memory_gib=8.0');
});

test('readDeviceInfo omits only fields whose getters throw', () => {
  const osThrows = readDeviceInfo({
    platform: 'linux',
    arch: 'x64',
    getSystemVersion: () => { throw new Error('unsupported'); },
    cpus: () => [{ model: 'Intel Core i7' }],
    totalmem: () => 16 * 1024 ** 3,
  });
  assert.equal(osThrows, 'platform=linux; app_arch=x64; cpu=Intel Core i7; memory_gib=16.0');

  const cpuAndMemThrow = readDeviceInfo({
    platform: 'win32',
    arch: 'arm64',
    getSystemVersion: () => '11.0',
    cpus: () => { throw new Error('EPERM'); },
    totalmem: () => { throw new Error('EPERM'); },
  });
  assert.equal(cpuAndMemThrow, 'platform=win32; os=11.0; app_arch=arm64');
});

test('readDeviceInfo default call returns structured fields without hostname or username', () => {
  const info = readDeviceInfo();
  const pairs = info.split('; ');
  assert.ok(pairs.includes(`platform=${process.platform}`));
  assert.ok(pairs.includes(`app_arch=${process.arch}`));
  for (const pair of pairs) {
    assert.match(pair, /^(platform|os|app_arch|cpu|memory_gib)=.+$/);
  }
  const hostname = os.hostname();
  if (hostname) {
    assert.equal(pairs.some((pair) => pair.startsWith('hostname=')), false);
  }
});
