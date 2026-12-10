'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readDeviceInfo, installDeviceInfoIpc } = require('./device-info');

test('readDeviceInfo formats platform, os, app_arch, cpu, and memory_gib without PII', () => {
  const info = readDeviceInfo({
    platform: 'win32',
    arch: 'x64',
    getSystemVersion: () => '10.0.22631',
    cpus: () => [{ model: 'AMD Ryzen 7 7840U' }],
    totalmem: () => 32 * (1024 ** 3),
  });
  assert.equal(info, 'platform=win32; os=10.0.22631; app_arch=x64; cpu=AMD Ryzen 7 7840U; memory_gib=32.0');
});

test('readDeviceInfo omits optional fields that throw or return empty', () => {
  const info = readDeviceInfo({
    platform: 'linux',
    arch: 'arm64',
    getSystemVersion: () => { throw new Error('unsupported'); },
    cpus: () => [],
    totalmem: () => { throw new Error('denied'); },
  });
  assert.equal(info, 'platform=linux; app_arch=arm64');
});

test('installDeviceInfoIpc enforces harness main-frame origin ownership', async () => {
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn), on() {} };
  const mainFrame = { url: 'http://127.0.0.1:3080/' };
  const webContents = { mainFrame, isDestroyed: () => false };
  installDeviceInfoIpc({
    ipcMain,
    getView: () => ({ webContents }),
    getOrigin: () => 'http://127.0.0.1:3080',
    readInfo: () => 'platform=linux; app_arch=x64',
  });

  const handler = handlers.get('shell:device-info');
  assert.equal(typeof handler, 'function');
  assert.equal(handler({ sender: webContents, senderFrame: mainFrame }), 'platform=linux; app_arch=x64');
  assert.throws(() => handler({ sender: webContents, senderFrame: { url: 'http://127.0.0.1:3080/' } }), /rejected sender/);
  assert.throws(() => handler({ sender: {}, senderFrame: mainFrame }), /rejected sender/);
});
