import assert from 'node:assert/strict';
import test from 'node:test';
import {
  en,
  setActiveCloudLocale,
  translateCloud,
  zh,
} from '../client-src/locales.js';
import { formatCloudErrorMessage } from '../client-src/cloud-store-normalize.js';

const PLACEHOLDER_RE = /\{(\w+)\}/g;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function extractPlaceholders(text) {
  const names = [];
  for (const match of String(text).matchAll(PLACEHOLDER_RE)) {
    names.push(match[1]);
  }
  return names.sort();
}

test('dsh-cloud zh and en catalogs have identical keys and non-empty strings', () => {
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.ok(zhKeys.length > 150, 'expected full catalog of keys');

  for (const key of zhKeys) {
    assert.equal(typeof zh[key], 'string', `zh[${key}] must be a string`);
    assert.equal(typeof en[key], 'string', `en[${key}] must be a string`);
    assert.ok(zh[key].trim().length > 0, `zh[${key}] must not be empty`);
    assert.ok(en[key].trim().length > 0, `en[${key}] must not be empty`);
  }
});

test('dsh-cloud zh and en catalogs preserve placeholder parity and zero CJK in en', () => {
  for (const key of Object.keys(zh)) {
    assert.deepEqual(
      extractPlaceholders(zh[key]),
      extractPlaceholders(en[key]),
      `placeholder mismatch for key ${key}`,
    );
    assert.equal(CJK_RE.test(en[key]), false, `en[${key}] must not contain CJK characters: ${en[key]}`);
  }
});

test('dsh-cloud catalogs forbid stale brands, platform-wrong terms, and ASCII ellipses', () => {
  const forbiddenZh = [/鲸屿/, /Wisle-Cloud/, /私有服务器/, /自建服(?!务器)/, /此 PC/, /当前检出/, /暂避提示/, /信封签名/, /槽位隔离/, /落盘/, /D:\\repo/, /\.\.\./];
  const forbiddenEn = [/This PC/i, /Current checkout/i, /Wisle-Cloud/, /Private server/i, /D:\\repo/, /\.\.\./];

  for (const [key, value] of Object.entries(zh)) {
    for (const pattern of forbiddenZh) {
      assert.equal(pattern.test(value), false, `zh[${key}] matched forbidden pattern ${pattern}: ${value}`);
    }
  }
  for (const [key, value] of Object.entries(en)) {
    for (const pattern of forbiddenEn) {
      assert.equal(pattern.test(value), false, `en[${key}] matched forbidden pattern ${pattern}: ${value}`);
    }
  }
});

test('translateCloud and formatCloudErrorMessage honor zh and en locales', () => {
  assert.equal(translateCloud('zh-CN', 'sessionEnv.localSubtitle'), '本地工作区');
  assert.equal(translateCloud('en-US', 'sessionEnv.localSubtitle'), 'Local workspace');
  assert.equal(translateCloud('zh', 'machine.thisPc'), '本机');
  assert.equal(translateCloud('en', 'machine.thisPc'), 'This computer');

  try {
    setActiveCloudLocale('en');
    assert.equal(formatCloudErrorMessage('OAUTH_TIMEOUT'), en['error.oauthTimeout']);
    setActiveCloudLocale('zh');
    assert.equal(formatCloudErrorMessage('OAUTH_TIMEOUT'), zh['error.oauthTimeout']);
  } finally {
    setActiveCloudLocale('zh');
  }
});
