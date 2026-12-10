'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  canonicalDesktopLocaleId,
  readDesktopLocaleCache,
  writeDesktopLocaleCache,
  installLocaleBridgeIpc,
} = require('./locale-cache');

function tempUserData(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-locale-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('canonicalDesktopLocaleId normalizes supported locales and falls back to en', () => {
  assert.equal(canonicalDesktopLocaleId('zh'), 'zh-CN');
  assert.equal(canonicalDesktopLocaleId('zh-CN'), 'zh-CN');
  assert.equal(canonicalDesktopLocaleId('zh-Hans-CN'), 'zh-CN');
  assert.equal(canonicalDesktopLocaleId('ja-JP'), 'ja');
  assert.equal(canonicalDesktopLocaleId('en-US'), 'en');
  assert.equal(canonicalDesktopLocaleId('ko-KR'), 'en');
});

test('writeDesktopLocaleCache and readDesktopLocaleCache round-trip canonical ids and ignore invalid files', (t) => {
  const userData = tempUserData(t);
  assert.equal(readDesktopLocaleCache(userData), undefined);

  writeDesktopLocaleCache(userData, 'zh');
  assert.equal(readDesktopLocaleCache(userData), 'zh-CN');

  writeDesktopLocaleCache(userData, 'ja-JP');
  assert.equal(readDesktopLocaleCache(userData), 'ja');

  fs.writeFileSync(path.join(userData, 'desktop', 'locale-cache'), 'bogus-locale\n', 'utf8');
  assert.equal(readDesktopLocaleCache(userData), undefined);
});

test('installLocaleBridgeIpc serves bootstrap languages/preference and persists onChange updates', async (t) => {
  const userData = tempUserData(t);
  const handles = new Map();
  const ons = new Map();
  const ipcMain = {
    handle: (ch, fn) => handles.set(ch, fn),
    on: (ch, fn) => ons.set(ch, fn),
  };
  const mainFrame = { url: 'http://127.0.0.1:3080/' };
  const webContents = { mainFrame, isDestroyed: () => false };
  const synced = [];

  installLocaleBridgeIpc({
    ipcMain,
    app: {
      getPath: () => userData,
      getPreferredSystemLanguages: () => ['zh-CN', 'en-US'],
    },
    getView: () => ({ webContents }),
    getOrigin: () => 'http://127.0.0.1:3080',
    readPreference: async () => null,
    onLocaleChanged: (id) => synced.push(id),
  });

  const bootstrap = handles.get('shell:locale-bootstrap');
  const changed = ons.get('shell:locale-changed');
  assert.equal(typeof bootstrap, 'function');
  assert.equal(typeof changed, 'function');

  assert.deepEqual(
    await bootstrap({ sender: webContents, senderFrame: mainFrame }),
    { languages: ['zh-CN', 'en-US'], preference: null },
  );

  // Notify locale change from owned harness main frame.
  changed({ sender: webContents, senderFrame: mainFrame }, 'zh-CN');
  assert.deepEqual(synced, ['zh-CN']);
  assert.equal(readDesktopLocaleCache(userData), 'zh-CN');

  // Subsequent bootstrap picks up the persisted cache when Host preference is null.
  assert.deepEqual(
    await bootstrap({ sender: webContents, senderFrame: mainFrame }),
    { languages: ['zh-CN', 'en-US'], preference: 'zh-CN' },
  );

  // Unowned sender is rejected / ignored.
  await assert.rejects(() => bootstrap({ sender: {}, senderFrame: mainFrame }), /rejected sender/);
  changed({ sender: {}, senderFrame: mainFrame }, 'en');
  assert.deepEqual(synced, ['zh-CN']);
});
