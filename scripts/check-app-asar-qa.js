'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { listPackage } = require('@electron/asar');

const FORBIDDEN_QA_PATTERNS = Object.freeze([
  /^tools\/desktop-qa(?:\/|$)/i,
  /^src\/main\/release-ui-/i,
  /^src\/main\/(?:appendix-a|composer-official|remote-gate|shell-p0)-qa(?:\.test)?\.js$/i,
]);

/**
 * Normalize an asar entry path to forward-slash relative form without leading slash.
 * @param {string} entry
 * @returns {string}
 */
function normalizeAsarEntry(entry) {
  return String(entry || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Return any asar entries that belong to source-only desktop QA harnesses.
 * @param {string[]} entries
 * @returns {string[]}
 */
function findForbiddenAsarQaEntries(entries) {
  const hits = [];
  for (const raw of entries || []) {
    const normalized = normalizeAsarEntry(raw);
    if (FORBIDDEN_QA_PATTERNS.some((pattern) => pattern.test(normalized))) {
      hits.push(normalized);
    }
  }
  return hits;
}

/**
 * Inspect a packaged `app.asar` and fail if any `tools/desktop-qa/` or
 * source-only QA harness file was bundled into the archive.
 * @param {string} asarPath
 * @returns {{ checked: number }}
 */
function assertAppAsarExcludesSourceQa(asarPath) {
  if (!asarPath || !fs.existsSync(asarPath)) {
    throw new Error(`app.asar not found at ${asarPath}`);
  }
  const entries = listPackage(asarPath, { isPack: false });
  const forbidden = findForbiddenAsarQaEntries(entries);
  if (forbidden.length > 0) {
    throw new Error(
      `app.asar must not contain source-only QA files (${forbidden.length} found): ${forbidden.slice(0, 10).join(', ')}`,
    );
  }
  return { checked: entries.length };
}

if (require.main === module) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : '';
  if (!target) {
    console.error('Usage: node scripts/check-app-asar-qa.js <path-to-app.asar>');
    process.exit(2);
  }
  const { checked } = assertAppAsarExcludesSourceQa(target);
  console.log(`[check-app-asar-qa] OK (${checked} entries checked, 0 source-only QA files)`);
}

module.exports = {
  FORBIDDEN_QA_PATTERNS,
  findForbiddenAsarQaEntries,
  assertAppAsarExcludesSourceQa,
};
