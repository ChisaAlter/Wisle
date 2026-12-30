import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { walk, rel, read, fail } from './gate.mjs';

const HARNESS_CLIENT_PACKAGES_DIR = 'vendor/deepseek-harness/packages/client';
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_OR_FIXTURE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|test-fixtures|fixtures?)(?:\/|$)|-test-kit\.)/i;
const RULES = [
  { re: /云端共享已开启|Cloud sharing (?:is )?(?:on|enabled)\b/gi, message: 'forbidden production UI status probe ("云端共享已开启" / "Cloud sharing on"); express sharing via the switch control' },
  { re: /其他在线设备|Other (?:devices online|online devices)\b/gi, message: 'forbidden online device count label ("其他在线设备" / "Other devices online")' },
  { re: /['"`][\u4e00-\u9fa5A-Za-z0-9]{2,8}已开启['"`]|(?:\btext|\blabel)\s*[:=]\s*['"`]已开启['"`]/g, message: 'forbidden standalone "…已开启" status label; state belongs in a switch control' },
  { re: /\b(?:text|label)\s*[:=]\s*['"`][a-z][a-z0-9]*(?:_[a-z0-9]+)+['"`]|>\s*[a-z][a-z0-9]*(?:_[a-z0-9]+){1,4}\s*</g, message: 'forbidden raw snake_case internal status code in text/label or JSX text; map to localized copy' },
];

/** @param {string} source */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/**
 * Find production UI copy violations in a JS/TS source snippet (comments stripped).
 * @param {string} source
 * @returns {string[]}
 */
function findProductionUiCopyHits(source) {
  const text = stripComments(source);
  /** @type {string[]} */
  const messages = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(text)) messages.push(rule.message);
  }
  return messages;
}

/** @param {string} r */
function isScannableSource(r) {
  if (!CODE_EXT_RE.test(r) || TEST_OR_FIXTURE_RE.test(r)) return false;
  if (r.includes('/node_modules/') || r.includes('/dist/') || r.includes('/build/')) return false;
  if (r.startsWith('src/renderer/whale-ui/') || r.startsWith('src/renderer/launcher-ui/') || r.startsWith('mobile/web/whale-ui/')) return false;
  return !r.endsWith('.bundle.js') && !r.endsWith('.min.js');
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
export function checkProductionUiCopy(root, violations) {
  const scanDirs = ['src', 'dsh-acp/client-src'];
  const vendorRoot = join(root, 'vendor');
  if (existsSync(vendorRoot)) {
    for (const name of readdirSync(vendorRoot)) {
      if (name.startsWith('dsh-')) scanDirs.push(`vendor/${name}/src`);
    }
  }
  const harnessClientRoot = join(root, HARNESS_CLIENT_PACKAGES_DIR);
  if (existsSync(harnessClientRoot)) {
    for (const name of readdirSync(harnessClientRoot)) {
      scanDirs.push(`${HARNESS_CLIENT_PACKAGES_DIR}/${name}/src`);
    }
  }
  for (const dir of scanDirs) {
    for (const p of walk(join(root, dir))) {
      const r = rel(root, p);
      if (!isScannableSource(r)) continue;
      for (const msg of findProductionUiCopyHits(read(p))) fail(violations, r, msg);
    }
  }
}
