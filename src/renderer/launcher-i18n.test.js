'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadLauncherPage } = require('./launcher-test-kit.cjs');

test('launcher.html hydrates English static + dynamic UI and updates live on shell:locale', async () => {
  let pushLocale = null;
  const { document, window, fireDOMContentLoaded } = loadLauncherPage({
    api: {
      launcherStatus: async () => ({
        version: '0.1.33',
        launcherPackage: false,
        desktop: { state: 'stopped' },
        routes: [{ id: 'github', label: 'GitHub', detail: 'Direct', verified: true }],
        downloadRoute: 'github',
        config: { locale: 'en', quitAfterStart: true, autoStartDesktop: false, askOnUpdate: true },
      }),
      onLocale: (cb) => {
        pushLocale = cb;
        return () => { pushLocale = null; };
      },
    },
  });
  fireDOMContentLoaded();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(typeof pushLocale, 'function', 'launcher must subscribe to shell:locale');
  assert.equal(document.documentElement.lang, 'zh-CN');

  // Switch live to English via shell:locale
  pushLocale('en');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(document.getElementById('tab-home').textContent.trim(), 'Home');
  assert.equal(document.getElementById('tab-versions').textContent.trim(), 'Versions');
  assert.equal(document.getElementById('tab-settings').textContent.trim(), 'Settings');
  assert.equal(document.getElementById('home-desktop-title').textContent.trim(), 'Wisle Desktop');
  assert.equal(document.getElementById('btn-start').textContent.trim(), 'Start Desktop');
  assert.equal(document.getElementById('btn-check-update').textContent.trim(), 'Check for Updates');
  assert.equal(document.getElementById('home-status').textContent.trim(), 'Desktop Stopped');

  // Switch live back to Chinese
  pushLocale('zh');
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(document.getElementById('tab-home').textContent.trim(), '首页');
  assert.equal(document.getElementById('home-desktop-title').textContent.trim(), 'Wisle 桌面端');
  assert.equal(document.getElementById('btn-start').textContent.trim(), '启动桌面端');
  assert.equal(document.getElementById('home-status').textContent.trim(), '桌面端未运行');
  assert.equal(window.shellI18n.getLocale(), 'zh');
});
