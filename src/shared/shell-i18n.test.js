'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const shellI18n = require('./shell-i18n');

test('shell-i18n catalogs have strict zh/en key and placeholder parity', () => {
  const zhKeys = Object.keys(shellI18n.CATALOG.zh).sort();
  const enKeys = Object.keys(shellI18n.CATALOG.en).sort();
  assert.deepEqual(enKeys, zhKeys, 'en and zh catalogs must define the exact same keys');
  assert.ok(zhKeys.length > 100, 'catalog should cover all shell surfaces');

  const placeholders = (text) => [...String(text).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const key of zhKeys) {
    const zhVal = shellI18n.CATALOG.zh[key];
    const enVal = shellI18n.CATALOG.en[key];
    assert.equal(typeof zhVal, 'string', `zh[${key}] must be a string`);
    assert.equal(typeof enVal, 'string', `en[${key}] must be a string`);
    assert.ok(zhVal.length > 0, `zh[${key}] must be non-empty`);
    assert.ok(enVal.length > 0, `en[${key}] must be non-empty`);
    assert.deepEqual(
      placeholders(enVal),
      placeholders(zhVal),
      `placeholder mismatch for key "${key}": zh=${JSON.stringify(zhVal)} en=${JSON.stringify(enVal)}`,
    );
    assert.doesNotMatch(
      enVal,
      /[\u4e00-\u9fff]/,
      `en[${key}] must not contain Simplified Chinese characters: ${enVal}`,
    );
  }
});

test('normalizeLocale, htmlLangFor, resolveInitialLocale, and t() interpolation', () => {
  assert.equal(shellI18n.normalizeLocale('en'), 'en');
  assert.equal(shellI18n.normalizeLocale('en-US'), 'en');
  assert.equal(shellI18n.normalizeLocale('EN_gb'), 'en');
  assert.equal(shellI18n.normalizeLocale('zh'), 'zh');
  assert.equal(shellI18n.normalizeLocale('zh-CN'), 'zh');
  assert.equal(shellI18n.normalizeLocale(''), 'zh');
  assert.equal(shellI18n.normalizeLocale(null), 'zh');
  assert.equal(shellI18n.normalizeLocale('fr'), 'zh');

  assert.equal(shellI18n.htmlLangFor('en'), 'en');
  assert.equal(shellI18n.htmlLangFor('zh'), 'zh-CN');

  assert.equal(shellI18n.resolveInitialLocale({ search: '?locale=en', lang: 'zh-CN' }), 'en');
  assert.equal(shellI18n.resolveInitialLocale({ search: '?locale=zh', lang: 'en' }), 'zh');
  assert.equal(shellI18n.resolveInitialLocale({ search: '', datasetLocale: 'en', lang: 'zh-CN' }), 'en');
  assert.equal(shellI18n.resolveInitialLocale({ search: '', lang: 'en-US' }), 'en');
  assert.equal(shellI18n.resolveInitialLocale({ search: '', lang: 'zh-CN' }), 'zh');

  assert.equal(
    shellI18n.t('boot.recovery.scheduled', { seconds: 5, attempt: 1, maxAttempts: 3 }, 'en'),
    'Auto-restart 1/3 in 5s.',
  );
  assert.equal(
    shellI18n.t('boot.recovery.scheduled', { seconds: 5, attempt: 1, maxAttempts: 3 }, 'zh'),
    '5 秒后进行第 1/3 次自动重启。',
  );
  assert.equal(shellI18n.t('missing.key.example', undefined, 'en'), 'missing.key.example');
});

test('classic-script browser runtime resolves ?locale=en synchronously, hydrates DOM, and updates live on watchLocale', () => {
  const attrsOf = (init = {}) => {
    const map = new Map(Object.entries(init));
    return {
      textContent: '',
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
    };
  };
  const titleEl = attrsOf({ 'data-i18n': 'updateCenter.docTitle' });
  const headingEl = attrsOf({ 'data-i18n': 'updateCenter.title' });
  const closeEl = attrsOf({ 'data-i18n-attr': 'aria-label:updateCenter.close' });
  const docEl = {
    lang: 'zh-CN',
    dataset: {},
    attrs: new Map([['lang', 'zh-CN']]),
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'lang') this.lang = String(v); },
  };
  const doc = {
    readyState: 'complete',
    title: '更新',
    documentElement: docEl,
    querySelector: (sel) => (sel === 'title[data-i18n]' ? titleEl : null),
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n]') return [titleEl, headingEl];
      if (sel === '[data-i18n-attr]') return [closeEl];
      return [];
    },
    addEventListener: () => {},
  };
  const win = {};
  const sandbox = {
    window: win,
    globalThis: win,
    document: doc,
    location: { search: '?locale=en' },
    URLSearchParams,
    console,
  };
  const src = fs.readFileSync(path.join(__dirname, 'shell-i18n.js'), 'utf8');
  vm.runInNewContext(src, sandbox);

  assert.equal(win.shellI18n.getLocale(), 'en');
  assert.equal(docEl.lang, 'en');
  assert.equal(doc.title, 'Updates');
  assert.equal(headingEl.textContent, 'Software Updates');
  assert.equal(closeEl.getAttribute('aria-label'), 'Close');

  let pushLocale = null;
  const seen = [];
  const unsub = win.shellI18n.subscribe((loc) => seen.push(loc));
  const stopWatch = win.shellI18n.watchLocale({
    onLocale: (cb) => {
      pushLocale = cb;
      return () => { pushLocale = null; };
    },
  });

  pushLocale('zh');
  assert.equal(win.shellI18n.getLocale(), 'zh');
  assert.equal(docEl.lang, 'zh-CN');
  assert.equal(doc.title, '更新');
  assert.equal(headingEl.textContent, '软件更新');
  assert.equal(closeEl.getAttribute('aria-label'), '关闭');
  assert.deepEqual(seen, ['zh']);

  unsub();
  stopWatch();
  assert.equal(pushLocale, null);
});
