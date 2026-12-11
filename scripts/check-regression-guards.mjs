#!/usr/bin/env node
// Zero-dependency structural gate keeping WhaleIsle's anti-regression system intact
// (runs in CI before `npm ci`; `.cursor/rules` YAML and renderer `knip.json` guards
// live in `scripts/check-project-guards.mjs`):
// 1. Every custom ESLint rule in scripts/eslint-rules/index.mjs has a unit test.
// 2. Retired .i18n.yaml files and internal docs/**/*.en.md duplicates stay out.
// 3. Every active docs/features/*.md card is indexed in docs/features/README.md.
// 4. Every harness-desktop-forks marker carries at least one assertion token.
// 5. Design-language & motion CSS/HTML invariants stay enforced in code.
// 6. Retired HTTP RemoteGateway stack and legacy relay URL stay removed.
// 7. Root AGENTS.md stays concise (<= 512 B), CLAUDE.md/GEMINI.md remain @AGENTS.md shims,
//    and pruned/unauthorized agent rules or skills stay removed.
// 8. .nvmrc satisfies package.json#engines.node.
// 9. No hardcoded personal user paths or real #offer= pairing payloads in host source/docs.
// 10. No cross-layer dependency cycles (SCCs) across production modules, and no stale
//     entries in scripts/layer-boundary-baseline.json.
// 11. Every shipped bundled plugin in package.json#build.extraResources with *.test.* files
//     is mapped in scripts/lib/plugin-test-manifest.mjs (run by npm run test:plugins).
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { repoRoot, fail, walk, rel, isMain, read } from './lib/gate.mjs';
import { assertNodeVersion } from './lib/node-version.mjs';
import { checkCrossLayerCyclesAndRatchet } from './lib/layer-boundary-cycles.mjs';
import { getPluginTestManifestMap } from './lib/plugin-test-manifest.mjs';
import { resolveMarkdownTarget, splitMarkdownLink } from './verify-md-links.mjs';

const localRequire = createRequire(import.meta.url);
const MAX_AGENTS_MD_BYTES = 512;
const FORBIDDEN_GLOBAL_AGENT_FILES = [
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.github/copilot-instructions.md',
];
const LEAK_SCAN_DIRS = ['src', 'scripts', 'tools', 'mobile', 'dsh-acp', '.cursor', '.devin', '.github', 'docs'];
const LEAK_SCAN_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|mdc|yml|yaml|sh|ps1|py|kt|kts|html|css)$/i;
const LEAK_TEST_OR_FIXTURE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec|fixture)\.[^/]+|[^/]+-test-kit\.[^/]+)$/i;
const WIN_USER_PATH_RE = /[A-Za-z]:[/\\]Users[/\\]([A-Za-z0-9._-]+)/g;
const MAC_USER_PATH_RE = /(?:^|[\s'"`(=])\/Users\/([A-Za-z0-9._-]+)(?=\/|$)/gm;
const OFFER_PAYLOAD_RE = /#offer=[A-Za-z0-9._~%+/=-]{20,}/;
const GENERIC_USER_NAMES = new Set([
  'user', 'username', 'your-user', 'your_user', 'you', 'me', 'alice', 'bob',
  'dev', 'developer', 'demo', 'example', 'runner', 'admin', 'name', 'test',
  'default', 'public',
]);
const LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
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
const RETIRED_HTTP_REMOTE_FILES = [
  'src/main/remote.js',
  'src/main/remote.test.js',
  'src/shared/offer.js',
  'src/shared/relay-frames.js',
  'mobile/web/host/login.js',
  'mobile/web/host/offer.js',
  'mobile/web/host/handshake.js',
  'mobile/web/host/events.js',
];

/** @param {string} text */
function stripFencesAndCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkEslintRulesTested(root, violations) {
  const indexFile = join(root, 'scripts/eslint-rules/index.mjs');
  if (!existsSync(indexFile)) return;
  const source = read(indexFile);
  const block = /rules:\s*\{([\s\S]*?)\}\s*,?\s*\}/.exec(source);
  if (!block) {
    fail(violations, 'scripts/eslint-rules/index.mjs', 'cannot locate exported rules object');
    return;
  }
  const rulesDir = join(root, 'scripts/eslint-rules');
  let corpus = '';
  for (const p of walk(rulesDir)) {
    if (p.endsWith('.test.mjs')) corpus += '\n' + read(p);
  }
  for (const rawLine of block[1].split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '').trim().replace(/,$/, '');
    if (!line) continue;
    const kv = /^['"]?([a-z0-9-]+)['"]?\s*:\s*([A-Za-z0-9_$]+)$/.exec(line);
    const shorthand = /^([A-Za-z0-9_$]+)$/.exec(line);
    const key = kv ? kv[1] : (shorthand ? shorthand[1] : null);
    const ident = kv ? kv[2] : (shorthand ? shorthand[1] : null);
    if (!key || !ident) continue;
    const covered = corpus.includes(`whaleisle/${key}`)
      || corpus.includes(`'${key}'`)
      || corpus.includes(`"${key}"`)
      || new RegExp(`\\b${ident}\\b`).test(corpus);
    if (!covered) {
      fail(violations, 'scripts/eslint-rules/index.mjs', `custom ESLint rule "${key}" has no test in scripts/eslint-rules/*.test.mjs`);
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkRetiredDocBloat(root, violations) {
  for (const name of readdirSync(root).sort()) {
    if (name.endsWith('.i18n.yaml')) {
      fail(violations, name, 'retired .i18n.yaml metadata must be removed');
    }
  }
  for (const p of walk(join(root, '.github'))) {
    if (p.endsWith('.i18n.yaml')) {
      fail(violations, rel(root, p), 'retired .i18n.yaml metadata must be removed');
    }
  }
  for (const p of walk(join(root, 'docs'))) {
    const r = rel(root, p);
    if (r.endsWith('.i18n.yaml')) {
      fail(violations, r, 'retired .i18n.yaml metadata must be removed');
    } else if (r.endsWith('.en.md')) {
      fail(violations, r, 'internal docs/**/*.en.md duplicate must be removed; keep English only on external docs');
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkFeatureIndex(root, violations) {
  const featuresDir = join(root, 'docs/features');
  if (!existsSync(featuresDir)) return;
  const cards = readdirSync(featuresDir)
    .sort()
    .filter((name) => name.endsWith('.md') && !name.endsWith('.en.md') && name !== 'README.md' && name !== '_template.md');
  const indexFile = join(featuresDir, 'README.md');
  if (!existsSync(indexFile)) {
    for (const name of cards) {
      fail(violations, `docs/features/${name}`, 'active feature card requires docs/features/README.md index');
    }
    return;
  }
  const indexText = stripFencesAndCode(read(indexFile));
  const prefix = 'docs/features/';
  /** @type {Set<string>} */
  const linked = new Set();
  for (const m of indexText.matchAll(LINK_RE)) {
    const raw = m[1].replace(/<|>/g, '');
    if (/^[a-z]+:/i.test(raw) || raw.startsWith('//')) continue;
    const { target } = splitMarkdownLink(raw);
    if (!target) continue;
    const resolved = resolveMarkdownTarget(root, indexFile, target, false);
    if (!resolved || resolved.escapedRoot) {
      fail(violations, 'docs/features/README.md', `indexed feature card "${raw}" is invalid`);
      continue;
    }
    const resolvedRel = rel(root, resolved.dest);
    if (!resolvedRel.startsWith(prefix)) continue;
    const cardName = resolvedRel.slice(prefix.length);
    if (!cardName || cardName.includes('/') || !cardName.endsWith('.md')) continue;
    linked.add(cardName);
  }
  for (const name of cards) {
    if (!linked.has(name)) {
      fail(violations, `docs/features/${name}`, 'active feature card is not indexed in docs/features/README.md');
    }
  }
  for (const target of [...linked].sort()) {
    if (!existsSync(join(featuresDir, target))) {
      fail(violations, 'docs/features/README.md', `indexed feature card "${target}" does not exist`);
    }
  }
}

/**
 * @typedef {{ desktopPackages: number, compositionRows: number, forkMarkers: number, npmVersion: string }} ForkVerificationStats
 */

/**
 * Determine whether `root` is the official desktop repository or a fork-guarded fixture
 * where missing vendor pin/tree/assertion artifacts must fail closed instead of skipping.
 * @param {string} root
 * @returns {boolean}
 */
function isForkGuardRequired(root) {
  if (
    existsSync(join(root, 'src/shared/harness-desktop-forks.js'))
    || existsSync(join(root, 'vendor/harness-upstream.json'))
    || existsSync(join(root, 'vendor/deepseek-harness/package.json'))
  ) {
    return true;
  }
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(read(pkgPath));
    return pkg?.name === 'deepseek-harness-desktop';
  } catch {
    return false;
  }
}

/**
 * Load canonical pin reader from `src/shared/harness-upstream.js`.
 * @param {string} root
 * @returns {{ readPin: (rootDir: string) => { repo: string, ref: string, sha: string, npm: string } }}
 */
function loadUpstreamPinModule(root) {
  const rootModule = join(root, 'src/shared/harness-upstream.js');
  if (existsSync(rootModule)) {
    return localRequire(rootModule);
  }
  return localRequire('../src/shared/harness-upstream.js');
}

/**
 * @param {string} root
 * @param {any} mod
 * @param {string[]} violations
 * @returns {ForkVerificationStats | null}
 */
function verifyVendorForks(root, mod, violations) {
  const vendorRoot = join(root, 'vendor/deepseek-harness');
  const vendorPkgPath = join(vendorRoot, 'package.json');
  const upstreamMetaPath = join(root, 'vendor/harness-upstream.json');
  let missingPrerequisite = false;
  if (!existsSync(vendorPkgPath)) {
    fail(violations, 'vendor/deepseek-harness/package.json', 'missing pinned vendor harness package.json; cannot skip fork verification');
    missingPrerequisite = true;
  }
  if (!existsSync(upstreamMetaPath)) {
    fail(violations, 'vendor/harness-upstream.json', 'missing vendor/harness-upstream.json pin; cannot skip fork verification');
    missingPrerequisite = true;
  }
  if (typeof mod.assertDesktopForks !== 'function') {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'assertDesktopForks must be exported as a function');
    missingPrerequisite = true;
  }
  if (missingPrerequisite) return null;

  try {
    const { readPin } = loadUpstreamPinModule(root);
    const pin = readPin(root);
    const npmVersion = pin.npm.trim();
    const result = mod.assertDesktopForks(vendorRoot, npmVersion);
    return {
      desktopPackages: typeof result?.desktopPackages === 'number' ? result.desktopPackages : mod.DESKTOP_PACKAGES.length,
      compositionRows: typeof result?.compositionRows === 'number' ? result.compositionRows : mod.COMPOSITION_ROWS.length,
      forkMarkers: typeof result?.forkMarkers === 'number' ? result.forkMarkers : mod.FORK_FILE_MARKERS.length,
      npmVersion,
    };
  } catch (error) {
    fail(violations, 'src/shared/harness-desktop-forks.js', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * @param {any[]} markers
 * @param {string[]} violations
 */
function validateForkMarkerEntries(markers, violations) {
  for (const entry of markers) {
    if (!entry?.file || typeof entry.file !== 'string') {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'fork marker entry is missing a valid file path');
      continue;
    }
    const lists = [
      ['includes', entry.includes],
      ['excludes', entry.excludes],
    ];
    let invalidList = false;
    let tokenCount = 0;
    for (const [field, value] of lists) {
      if (value === undefined) continue;
      if (!Array.isArray(value)) {
        fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" ${field} must be an array`);
        invalidList = true;
        continue;
      }
      tokenCount += value.length;
      for (const token of value) {
        if (typeof token !== 'string' || token.length === 0) {
          fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" contains an empty assertion string`);
        }
      }
    }
    if (!invalidList && tokenCount === 0) {
      fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" must define at least one include or exclude token`);
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 * @returns {ForkVerificationStats | null}
 */
function checkForkMarkers(root, violations) {
  const forksFile = join(root, 'src/shared/harness-desktop-forks.js');
  if (!existsSync(forksFile)) {
    if (isForkGuardRequired(root)) {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'missing harness-desktop-forks.js in fork-guarded repository');
    }
    return null;
  }
  let mod;
  try {
    mod = localRequire(forksFile);
  } catch (error) {
    fail(
      violations,
      'src/shared/harness-desktop-forks.js',
      `failed to load harness-desktop-forks.js: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (!mod || typeof mod !== 'object') {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'harness-desktop-forks.js must export an object');
    return null;
  }
  let hasInvalidExport = false;
  if (!Array.isArray(mod.DESKTOP_PACKAGES) || mod.DESKTOP_PACKAGES.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'DESKTOP_PACKAGES must not be empty');
    hasInvalidExport = true;
  }
  if (!Array.isArray(mod.COMPOSITION_ROWS) || mod.COMPOSITION_ROWS.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'COMPOSITION_ROWS must not be empty');
    hasInvalidExport = true;
  }
  if (!Array.isArray(mod.FORK_FILE_MARKERS) || mod.FORK_FILE_MARKERS.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'FORK_FILE_MARKERS must not be empty');
    hasInvalidExport = true;
  }
  if (hasInvalidExport) return null;
  validateForkMarkerEntries(mod.FORK_FILE_MARKERS, violations);
  return verifyVendorForks(root, mod, violations);
}

/** @param {string} r */
function isIgnoredDesignAsset(r) {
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

const NESTED_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|document)\b/i;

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
function checkDesignInvariants(root, violations) {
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

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkRetiredHttpRemote(root, violations) {
  for (const relPath of RETIRED_HTTP_REMOTE_FILES) {
    if (existsSync(join(root, relPath))) {
      fail(violations, relPath, 'retired HTTP RemoteGateway stack file must stay removed');
    }
  }
  for (const dir of ['src', 'mobile/web']) {
    for (const p of walk(join(root, dir))) {
      const r = rel(root, p);
      if (isIgnoredDesignAsset(r) || r === 'mobile/web/chisacode/daemon-client.bundle.js') continue;
      if (!/\.(?:js|mjs|cjs)$/.test(r) || /\.test\.(?:js|mjs|cjs)$/.test(r) || r === 'src/shared/lan.js') continue;
      const text = read(p);
      if (text.includes('http://125.124.85.212:8411')) {
        fail(violations, r, 'retired legacy HTTP relay URL http://125.124.85.212:8411 must not appear in runtime code');
      }
      if (/\bnew\s+RemoteGateway\b/.test(text)) {
        fail(violations, r, 'retired RemoteGateway instantiation must not be reintroduced');
      }
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkAgentContextBudget(root, violations) {
  const agentsPath = join(root, 'AGENTS.md');
  const requiresRoot = existsSync(join(root, 'CLAUDE.md'))
    || existsSync(join(root, 'GEMINI.md'))
    || existsSync(join(root, 'package.json'));
  if (!existsSync(agentsPath)) {
    if (requiresRoot) fail(violations, 'AGENTS.md', 'root AGENTS.md must exist');
  } else {
    const bytes = Buffer.byteLength(read(agentsPath), 'utf8');
    if (bytes > MAX_AGENTS_MD_BYTES) {
      fail(violations, 'AGENTS.md', `root AGENTS.md (${bytes} B) exceeds ${MAX_AGENTS_MD_BYTES} B ratchet limit`);
    }
  }
  for (const shim of ['CLAUDE.md', 'GEMINI.md']) {
    const shimPath = join(root, shim);
    if (!existsSync(shimPath)) {
      if (requiresRoot) fail(violations, shim, 'root agent shim must exist and equal "@AGENTS.md"');
      continue;
    }
    if (read(shimPath).trim() !== '@AGENTS.md') {
      fail(violations, shim, 'root agent shim must remain "@AGENTS.md"');
    }
  }
  for (const forbidden of FORBIDDEN_GLOBAL_AGENT_FILES) {
    if (existsSync(join(root, forbidden))) {
      fail(violations, forbidden, 'unauthorized global agent instruction file must not be added');
    }
  }
  for (const p of walk(join(root, '.cursor/rules'))) {
    if (p.endsWith('.mdc')) {
      fail(violations, rel(root, p), 'pruned .cursor/rules file must not be reintroduced without ablation evidence');
    }
  }
  for (const p of walk(join(root, '.devin/skills'))) {
    if (p.endsWith('.md')) {
      fail(violations, rel(root, p), 'pruned .devin/skills file must not be reintroduced without ablation evidence');
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkNodeVersionPin(root, violations) {
  const nvmrcPath = join(root, '.nvmrc');
  const pkgPath = join(root, 'package.json');
  if (!existsSync(nvmrcPath) || !existsSync(pkgPath)) return;
  const pinned = read(nvmrcPath).trim();
  if (!pinned) {
    fail(violations, '.nvmrc', '.nvmrc must declare a Node version');
    return;
  }
  let enginesNode;
  try {
    enginesNode = JSON.parse(read(pkgPath))?.engines?.node;
  } catch (error) {
    fail(violations, 'package.json', `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (!enginesNode) return;
  try {
    assertNodeVersion(pinned, enginesNode);
  } catch (error) {
    fail(violations, '.nvmrc', `.nvmrc (${pinned}) does not satisfy package.json#engines.node (${enginesNode}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * @param {string} text
 * @returns {string | null}
 */
function findPersonalUserPath(text) {
  for (const re of [WIN_USER_PATH_RE, MAC_USER_PATH_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const user = match[1];
      if (!GENERIC_USER_NAMES.has(user.toLowerCase())) {
        return match[0].trim();
      }
    }
  }
  return null;
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function collectHostLeakScanFiles(root) {
  /** @type {string[]} */
  const files = [];
  for (const name of readdirSync(root).sort()) {
    if (/\.(?:md|js|mjs|cjs)$/i.test(name)) files.push(join(root, name));
  }
  for (const dir of LEAK_SCAN_DIRS) {
    for (const full of walk(join(root, dir))) {
      const r = rel(root, full);
      if (r.includes('/node_modules/') || r.includes('/dist/') || r.includes('/build/') || r.includes('/.tmp/') || r.startsWith('dsh-acp/artifacts/')) continue;
      if (isIgnoredDesignAsset(r) || r.endsWith('.bundle.js') || r.endsWith('.min.js')) continue;
      if (LEAK_SCAN_EXT_RE.test(r)) files.push(full);
    }
  }
  return files;
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkNoLeakedSecretsOrUserPaths(root, violations) {
  for (const full of collectHostLeakScanFiles(root)) {
    const r = rel(root, full);
    if (LEAK_TEST_OR_FIXTURE_RE.test(r)) continue;
    const text = read(full);
    if (OFFER_PAYLOAD_RE.test(text)) {
      fail(violations, r, 'real #offer= pairing payload must not be committed');
    }
    const hit = findPersonalUserPath(text);
    if (hit) {
      fail(violations, r, `hardcoded personal user path "${hit}" must not be committed`);
    }
  }
}

const PLUGIN_TEST_FILE_RE = /(?:^|\/)[^/]+\.test\.[^/]+$/;
const PLUGIN_TEST_IGNORED_SEGMENTS = new Set(['node_modules', 'tests-dist', '.tmp', 'dist', '.git', 'artifacts']);

/**
 * Convert a simple POSIX glob (`*`, `**`, `?`) into an anchored RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

/**
 * Extract shipped bundled plugin directories from package.json#build.extraResources.
 * @param {any} pkg
 * @returns {string[]}
 */
function shippedPluginDirs(pkg) {
  const resources = pkg?.build?.extraResources;
  if (!Array.isArray(resources)) return [];
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const entry of resources) {
    if (!entry || typeof entry !== 'object') continue;
    const from = typeof entry.from === 'string' ? entry.from.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    const filter = Array.isArray(entry.filter) ? entry.filter : [];
    if (from === 'vendor') {
      for (const pat of filter) {
        if (typeof pat !== 'string' || pat.startsWith('!')) continue;
        const m = /^([^/]+)\/\*\*$/.exec(pat);
        if (m) dirs.add(`vendor/${m[1]}`);
      }
    } else if (from && !from.includes('/')) {
      const shipsCode = filter.some((/** @type {unknown} */ pat) => typeof pat === 'string' && !pat.startsWith('!') && (pat === '**/*' || pat === 'lib/**' || pat === 'package.json'));
      if (shipsCode) dirs.add(from);
    }
  }
  return [...dirs].sort();
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkBundledPluginTestsMapped(root, violations) {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return;
  let pkg;
  try {
    pkg = JSON.parse(read(pkgPath));
  } catch {
    return;
  }
  const manifest = getPluginTestManifestMap();
  for (const pluginDir of shippedPluginDirs(pkg)) {
    const absDir = join(root, pluginDir);
    if (!existsSync(absDir)) continue;
    const testFiles = [];
    for (const full of walk(absDir)) {
      const r = rel(root, full);
      const subParts = r.slice(pluginDir.length + 1).split('/');
      if (subParts.some((seg) => PLUGIN_TEST_IGNORED_SEGMENTS.has(seg))) continue;
      if (PLUGIN_TEST_FILE_RE.test(r)) testFiles.push(r);
    }
    if (testFiles.length === 0) continue;
    const globs = manifest.get(pluginDir);
    if (!globs || globs.length === 0) {
      fail(violations, pluginDir, `shipped bundled plugin has ${testFiles.length} test file(s) but is not mapped in scripts/lib/plugin-test-manifest.mjs`);
      continue;
    }
    const matchers = globs.map(globToRegExp);
    for (const testFile of testFiles) {
      if (!matchers.some((re) => re.test(testFile))) {
        fail(violations, testFile, `bundled plugin test file is not covered by scripts/lib/plugin-test-manifest.mjs globs for ${pluginDir}`);
      }
    }
  }
}

/**
 * @param {string} root
 * @returns {{ violations: string[], forkStats: ForkVerificationStats | null }}
 */
export function collectWithSummary(root) {
  /** @type {string[]} */
  const violations = [];
  checkEslintRulesTested(root, violations);
  checkRetiredDocBloat(root, violations);
  checkFeatureIndex(root, violations);
  const forkStats = checkForkMarkers(root, violations);
  checkDesignInvariants(root, violations);
  checkRetiredHttpRemote(root, violations);
  checkAgentContextBudget(root, violations);
  checkNodeVersionPin(root, violations);
  checkNoLeakedSecretsOrUserPaths(root, violations);
  checkCrossLayerCyclesAndRatchet(root, violations);
  checkBundledPluginTestsMapped(root, violations);
  return { violations, forkStats };
}

/**
 * @param {string} root
 * @returns {string[]}
 */
export function collect(root) {
  return collectWithSummary(root).violations;
}

if (isMain(import.meta.url)) {
  const { violations, forkStats } = collectWithSummary(repoRoot());
  if (forkStats) {
    console.log(
      `check-regression-guards: verified ${forkStats.desktopPackages} desktop packages, ${forkStats.compositionRows} composition rows, ${forkStats.forkMarkers} fork markers (pin ${forkStats.npmVersion})`,
    );
  }
  if (violations.length) {
    console.error(`check-regression-guards: ${violations.length} violation(s)`);
    for (const v of violations) console.error(`  ${v}`);
    process.exitCode = 1;
  } else {
    console.log('check-regression-guards: ok');
  }
}
