// Zero-dependency CSS/HTML design-language & focus-ring invariant checks.
// Used by `scripts/check-regression-guards.mjs` (runs in CI before `npm ci`).
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { fail, walk, rel, read } from './gate.mjs';

const DESIGN_SCAN_DIRS = ['src/renderer', 'src/shared', 'src/whale-ui', 'mobile/web', 'prototypes/boot-page'];
const FOCUS_OUTLINE_EXTRA_PATHS = [
  'vendor/dsh-whale/src/client/styles/bots.css',
  'vendor/deepseek-harness/packages/client/ui-settings-models/src/client/OnboardingModal.module.css',
];
const BARE_OUTLINE_SUPPRESSION_RE = /(?:^|[;\s])outline\s*:\s*(?:none|0(?:px)?)\b/i;
const BOOT_VAR_ALLOWED = new Set([
  'src/renderer/boot.css',
  'src/renderer/boot-tokens.css',
  'src/renderer/boot.html',
  'prototypes/boot-page/boot-prototype.css',
  'prototypes/boot-page/boot-prototype.html',
]);
const SCROLLBAR_ALLOWED = new Set(['src/shared/dsh-webui-tokens.css']);
const NESTED_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|document)\b/i;

/** @param {string} r */
export function isIgnoredDesignAsset(r) {
  return r.includes('/node_modules/')
    || r.startsWith('src/renderer/openui/')
    || r.startsWith('src/renderer/whale-ui/')
    || r.startsWith('mobile/web/whale-ui/')
    || r.startsWith('src/renderer/pet-live2d/ort/')
    || r === 'src/renderer/welcome/welcome.js'
    || r === 'src/renderer/pet-live2d/anime4k.js';
}

/** @param {string} text */
function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Split a comma-separated CSS selector list at top-level commas.
 * @param {string} selectorList
 * @returns {string[]}
 */
function splitSelectors(selectorList) {
  /** @type {string[]} */
  const out = [];
  let depth = 0;
  let current = '';
  for (const ch of selectorList) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) out.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed) out.push(trimmed);
  return out;
}

/**
 * Advance past a balanced `{ ... }` block starting immediately after `{`.
 * @param {string} css
 * @param {number} start
 * @returns {number}
 */
function skipBalancedBraces(css, start) {
  let pos = start;
  let depth = 1;
  while (pos < css.length && depth > 0) {
    if (css[pos] === '{') depth += 1;
    else if (css[pos] === '}') depth -= 1;
    pos += 1;
  }
  return pos;
}

/**
 * Find the end of a CSS rule header at top-level `{`, `;`, or `}`.
 * @param {string} css
 * @param {number} start
 * @returns {number}
 */
function findRuleHeaderEnd(css, start) {
  let pos = start;
  let paren = 0;
  let bracket = 0;
  while (pos < css.length) {
    const ch = css[pos];
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (paren === 0 && bracket === 0 && (ch === '{' || ch === ';' || ch === '}')) break;
    pos += 1;
  }
  return pos;
}

/**
 * Extract leaf CSS rules `{ selector, body }` from a comment-stripped stylesheet.
 * @param {string} css
 * @returns {Array<{ selector: string, body: string }>}
 */
function extractCssRules(css) {
  /** @type {Array<{ selector: string, body: string }>} */
  const rules = [];
  const n = css.length;
  /** @param {number} start */
  function scanBlock(start) {
    let pos = start;
    while (pos < n) {
      while (pos < n && /[\s;]/.test(css[pos])) pos += 1;
      if (pos >= n || css[pos] === '}') return pos + 1;
      const headerStart = pos;
      pos = findRuleHeaderEnd(css, pos);
      if (pos >= n) return pos;
      if (css[pos] === ';') { pos += 1; continue; }
      if (css[pos] === '}') return pos + 1;
      const header = css.slice(headerStart, pos).trim();
      pos += 1; // skip '{'
      if (header.startsWith('@')) {
        pos = NESTED_AT_RULE_RE.test(header) ? scanBlock(pos) : skipBalancedBraces(css, pos);
        continue;
      }
      const bodyStart = pos;
      pos = skipBalancedBraces(css, pos);
      const body = css.slice(bodyStart, pos - 1);
      if (header) rules.push({ selector: header, body });
    }
    return pos;
  }
  scanBlock(0);
  return rules;
}

/**
 * Find bare `outline: none` / `outline: 0` declarations lacking a matching `:focus-visible` rule.
 * @param {string} cssText
 * @returns {string[]}
 */
export function findBareOutlineSuppressions(cssText) {
  const rules = extractCssRules(stripCssComments(cssText));
  /** @type {Set<string>} */
  const focusVisibleBases = new Set();
  /** @type {Set<string>} */
  const delegatedFocusVisibleBases = new Set();
  for (const { selector, body } of rules) {
    const suppresses = BARE_OUTLINE_SUPPRESSION_RE.test(body);
    const hasVisualReplacement = /\b(?:box-shadow|stroke)\s*:/i.test(body);
    if (suppresses && !hasVisualReplacement) continue;
    for (const sel of splitSelectors(selector)) {
      if (/:not\(\s*:focus-visible\s*\)/i.test(sel) || !/:focus-visible\b/i.test(sel)) continue;
      for (const m of sel.matchAll(/:has\(\s*(?:[>+~]\s*)?([^(),]+?):focus-visible\b/gi)) {
        const delegated = m[1].replace(/\s+/g, ' ').trim();
        if (delegated) delegatedFocusVisibleBases.add(delegated);
      }
      const base = sel.replace(/:focus-visible\b/gi, '').replace(/\s+/g, ' ').trim();
      if (base) focusVisibleBases.add(base);
    }
  }
  /** @type {string[]} */
  const issues = [];
  for (const { selector, body } of rules) {
    if (!BARE_OUTLINE_SUPPRESSION_RE.test(body)) continue;
    const hasVisualReplacement = /\b(?:box-shadow|stroke)\s*:/i.test(body);
    for (const sel of splitSelectors(selector)) {
      if (/:not\(\s*:focus-visible\s*\)/i.test(sel) || /:focus-within\b/i.test(sel)) continue;
      if (/:focus-visible\b/i.test(sel) && hasVisualReplacement) continue;
      const base = sel.replace(/:focus\b/gi, '').replace(/\s+/g, ' ').trim();
      const focusVisibleBase = sel.replace(/:focus(?:-visible)?\b/gi, '').replace(/\s+/g, ' ').trim();
      if (focusVisibleBases.has(base) || delegatedFocusVisibleBases.has(focusVisibleBase)) continue;
      issues.push(sel.replace(/\s+/g, ' '));
    }
  }
  return issues;
}

/**
 * Extract inline `<style>...</style>` CSS content from an HTML document.
 * @param {string} html
 * @returns {string}
 */
function extractHtmlStyleBlocks(html) {
  let css = '';
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    css += `${m[1]}\n`;
  }
  return css;
}

/**
 * Report bare outline suppressions found in a CSS snippet.
 * @param {string} relPath
 * @param {string} cssText
 * @param {string[]} violations
 */
function reportBareOutlineSuppressions(relPath, cssText, violations) {
  if (!cssText) return;
  for (const sel of findBareOutlineSuppressions(cssText)) {
    fail(violations, relPath, `forbidden bare outline: none/0 on "${sel}" without matching :focus-visible indicator`);
  }
}

/**
 * Check CSS-only design invariants on a comment-stripped stylesheet.
 * @param {string} relPath
 * @param {string} text
 * @param {string[]} violations
 */
function checkCssDesignInvariants(relPath, text, violations) {
  if (/#(?:2b5cff|6ea8ff|3964fe)\b/i.test(text)) {
    fail(violations, relPath, 'forbidden parallel blue palette color; use --dsw-alias-* tokens');
  }
  if (/font-weight\s*:\s*650\b/.test(text)) {
    fail(violations, relPath, 'forbidden font-weight: 650; use 400/500/600/700');
  }
  if (/(?:transition|animation)[^;{}]*backdrop-filter/i.test(text)) {
    fail(violations, relPath, 'forbidden transition/animation on backdrop-filter; animate opacity/transform only');
  }
  if (!SCROLLBAR_ALLOWED.has(relPath) && /::-webkit-scrollbar/.test(text)) {
    fail(violations, relPath, 'forbidden component ::-webkit-scrollbar; use shared src/shared/dsh-webui-tokens.css');
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
export function checkDesignInvariants(root, violations) {
  for (const dir of DESIGN_SCAN_DIRS) {
    for (const p of walk(join(root, dir))) {
      const r = rel(root, p);
      if (isIgnoredDesignAsset(r)) continue;
      if (!r.endsWith('.css') && !r.endsWith('.html')) continue;
      const raw = read(p);
      const isCss = r.endsWith('.css');
      const text = isCss ? stripCssComments(raw) : raw.replace(/<!--[\s\S]*?-->/g, '');
      if (!BOOT_VAR_ALLOWED.has(r) && /--boot-/.test(text)) {
        fail(violations, r, 'forbidden --boot-* token outside boot canvas');
      }
      reportBareOutlineSuppressions(r, isCss ? raw : extractHtmlStyleBlocks(text), violations);
      if (isCss) checkCssDesignInvariants(r, text, violations);
    }
  }
  for (const relPath of FOCUS_OUTLINE_EXTRA_PATHS) {
    const abs = join(root, relPath);
    if (existsSync(abs)) reportBareOutlineSuppressions(relPath, read(abs), violations);
  }
}
