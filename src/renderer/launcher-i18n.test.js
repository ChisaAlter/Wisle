'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const i18nDir = path.resolve(__dirname, '../launcher-ui/src/i18n');

test('launcher-ui zh and en i18n catalogs define identical key sets', () => {
  const zhSrc = fs.readFileSync(path.join(i18nDir, 'zh.ts'), 'utf8');
  const enSrc = fs.readFileSync(path.join(i18nDir, 'en.ts'), 'utf8');
  const extractKeys = (src) => [...src.matchAll(/^\s+'([a-zA-Z0-9._-]+)':/gm)].map((m) => m[1]).sort();
  const zhKeys = extractKeys(zhSrc);
  const enKeys = extractKeys(enSrc);
  assert.ok(zhKeys.length > 200, 'expected rich launcher i18n catalog');
  assert.deepEqual(enKeys, zhKeys, 'en.ts and zh.ts must share identical key sets');
});
