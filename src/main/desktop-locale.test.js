'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  SUPPORTED_LOCALES,
  resolveDesktopLocale,
  resolveDesktopStartupLocale,
  formatDesktopMessage,
} = require('./desktop-locale');
const {
  readDesktopLocaleCache,
  writeDesktopLocaleCache,
  readSystemLanguages,
  getActiveDesktopLocale,
  initActiveDesktopLocale,
  setActiveDesktopLocale,
} = require('./desktop-locale-state');
const { LOCALE_IPC, registerLocaleIpc } = require('./locale-ipc');

const tempDirs = [];
test.after(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-locale-'));
  tempDirs.push(dir);
  return dir;
}

test('all eight shipped dictionaries contain the complete English key set with non-empty values', () => {
  assert.deepEqual([...SUPPORTED_LOCALES], ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']);
  const enMessages = resolveDesktopLocale('en').messages;
  const requiredKeys = Object.keys(enMessages).sort();
  assert.ok(requiredKeys.length > 200, 'expected full desktop + Wisle shell dictionary');

  for (const code of SUPPORTED_LOCALES) {
    const resolved = resolveDesktopLocale(code);
    assert.equal(resolved.id, code === 'zh' ? 'zh-CN' : code);
    const keys = Object.keys(resolved.messages).sort();
    assert.deepEqual(keys, requiredKeys, `${code}: dictionary keys must match English key set`);
    for (const key of requiredKeys) {
      assert.equal(typeof resolved.messages[key], 'string', `${code}.${key} must be a string`);
      if (enMessages[key] !== '') {
        assert.ok(resolved.messages[key].length > 0, `${code}.${key} must be non-empty`);
      }
    }
  }
});

test('resolveDesktopLocale and resolveDesktopStartupLocale fall back safely to English for malformed inputs', () => {
  for (const input of ['', '   ', 'xx', 'ko-KR', '///', null, undefined, 42, {}]) {
    assert.equal(resolveDesktopLocale(input).id, 'en');
  }
  assert.equal(resolveDesktopLocale('zh-TW').id, 'zh-CN');
  assert.equal(resolveDesktopLocale('pt-BR').id, 'pt');
  assert.equal(resolveDesktopLocale('es_MX').id, 'es');
  assert.equal(resolveDesktopStartupLocale('fr', ['zh-CN']).id, 'fr');
  assert.equal(resolveDesktopStartupLocale(null, ['xx-YY', 'ru-RU', 'en-US']).id, 'ru');
  assert.equal(resolveDesktopStartupLocale('invalid', ['ko-KR']).id, 'en');
  assert.equal(formatDesktopMessage('Install v{version}', { version: '1.2.3' }), 'Install v1.2.3');
});

test('userData locale cache persists across restarts and ignores corrupt files', () => {
  const userData = tempDir();
  assert.equal(readDesktopLocaleCache(userData), undefined);

  writeDesktopLocaleCache(userData, 'ja');
  assert.equal(readDesktopLocaleCache(userData), 'ja');

  // Persisted cache wins over OS languages on restart before Web UI loads.
  const started = initActiveDesktopLocale({ userData, languages: ['en-US'] });
  assert.equal(started.id, 'ja');
  assert.equal(getActiveDesktopLocale().id, 'ja');

  // Explicit preference overrides cache.
  const overridden = initActiveDesktopLocale({ userData, preference: 'de', languages: ['en-US'] });
  assert.equal(overridden.id, 'de');

  // Corrupt cache falls back safely to OS languages.
  fs.writeFileSync(path.join(userData, 'desktop', 'locale-cache'), 'not-a-locale\n', 'utf8');
  assert.equal(readDesktopLocaleCache(userData), undefined);
  const recovered = initActiveDesktopLocale({ userData, languages: ['es-ES'] });
  assert.equal(recovered.id, 'es');
});

test('readSystemLanguages prefers getPreferredSystemLanguages and falls back to getLocale', () => {
  assert.deepEqual(
    readSystemLanguages({ getPreferredSystemLanguages: () => ['fr-FR', 'en-US'], getLocale: () => 'zh-CN' }),
    ['fr-FR', 'en-US'],
  );
  assert.deepEqual(
    readSystemLanguages({ getPreferredSystemLanguages: () => [], getLocale: () => 'de-DE' }),
    ['de-DE'],
  );
  assert.deepEqual(readSystemLanguages(null), []);
});

test('registerLocaleIpc enforces harness main-frame origin checks and triggers live shell refresh', async () => {
  const userData = tempDir();
  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle: (channel, fn) => { handlers.set(channel, fn); },
    on: (channel, fn) => { listeners.set(channel, fn); },
  };
  const mainFrame = { url: 'http://127.0.0.1:3080/workspace' };
  const harnessContents = { mainFrame, isDestroyed: () => false };
  const harnessView = { webContents: harnessContents };

  let menuRebuilds = 0;
  let trayRefreshes = 0;
  let platformNotifies = 0;
  initActiveDesktopLocale({ userData, languages: ['zh-CN'] });

  registerLocaleIpc({
    ipcMain,
    getHarnessView: () => harnessView,
    getHarnessOrigin: () => 'http://127.0.0.1:3080',
    getSystemLanguages: () => ['en-US', 'fr-FR'],
    readLocalePreference: async () => 'ja',
    onLocaleChanged: (nextLocale) => {
      const { changed } = setActiveDesktopLocale(nextLocale, { userData });
      if (changed) {
        menuRebuilds += 1;
        trayRefreshes += 1;
        platformNotifies += 1;
      }
    },
  });

  const bootstrap = handlers.get(LOCALE_IPC.bootstrap);
  const changed = listeners.get(LOCALE_IPC.changed);
  assert.equal(typeof bootstrap, 'function');
  assert.equal(typeof changed, 'function');

  // Authorized harness main frame receives { languages, preference } matching parseLocaleBootstrap.
  const payload = await bootstrap({ sender: harnessContents, senderFrame: mainFrame });
  assert.deepEqual(payload, { languages: ['en-US', 'fr-FR'], preference: 'ja' });

  // Unauthorized senders (subframe, wrong origin, other webContents) are rejected on bootstrap.
  await assert.rejects(
    () => bootstrap({ sender: harnessContents, senderFrame: { url: 'http://127.0.0.1:3080/sub' } }),
    /rejected locale request/,
  );
  await assert.rejects(
    () => bootstrap({ sender: {}, senderFrame: mainFrame }),
    /rejected locale request/,
  );
  await assert.rejects(
    () => bootstrap({ sender: harnessContents, senderFrame: { url: 'https://evil.example/' } }),
    /rejected locale request/,
  );

  // Unauthorized onChange is silently ignored without mutating state.
  changed({ sender: {}, senderFrame: mainFrame }, 'en');
  assert.equal(getActiveDesktopLocale().id, 'zh-CN');
  assert.equal(menuRebuilds, 0);

  // Authorized onChange updates active locale, writes cache, and triggers menu/tray/platformView refresh.
  changed({ sender: harnessContents, senderFrame: mainFrame }, 'ja');
  assert.equal(getActiveDesktopLocale().id, 'ja');
  assert.equal(readDesktopLocaleCache(userData), 'ja');
  assert.equal(menuRebuilds, 1);
  assert.equal(trayRefreshes, 1);
  assert.equal(platformNotifies, 1);

  // Redundant same-locale notification does not trigger unnecessary rebuilds.
  changed({ sender: harnessContents, senderFrame: mainFrame }, 'ja');
  assert.equal(menuRebuilds, 1);

  // Unsupported or malformed locale string falls back safely to English without throwing.
  changed({ sender: harnessContents, senderFrame: mainFrame }, 'xx-UNSUPPORTED');
  assert.equal(getActiveDesktopLocale().id, 'en');
  assert.equal(readDesktopLocaleCache(userData), 'en');
  assert.equal(menuRebuilds, 2);
});
