#!/usr/bin/env node
// This check runs before dependencies are installed in CI.
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { repoRoot, fail, walk, rel, isMain, read } from './lib/gate.mjs';
import { assertNodeVersion } from './lib/node-version.mjs';
import { checkCrossLayerCyclesAndRatchet } from './lib/layer-boundary-cycles.mjs';
import { checkBundledPluginTestsMapped } from './lib/bundled-plugin-tests-guard.mjs';
import { checkProductionUiCopy } from './lib/production-copy-guard.mjs';
import { checkForkMarkers } from './lib/vendor-fork-guards.mjs';
import {
  stripCssComments,
  findBareOutlineSuppressions,
  extractHtmlStyleBlocks,
} from './lib/css-outline-guard.mjs';
import {
  findAsymmetricSingleLinePadding,
  findSessionTabBarSymmetryViolations,
  findAppFrameTopbarSymmetryViolations,
  findDesktopSingleRowHeaderBorderViolations,
} from './lib/css-vertical-symmetry-guard.mjs';

export { findBareOutlineSuppressions, findAsymmetricSingleLinePadding };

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
const DESIGN_SCAN_DIRS = ['src/renderer', 'src/shared', 'src/whale-ui', 'mobile/web', 'prototypes/boot-page'];
const VERTICAL_SYMMETRY_EXTRA_DIRS = [
  'vendor/dsh-whale/src/client/styles',
];
const HARNESS_CLIENT_PACKAGES_DIR = 'vendor/deepseek-harness/packages/client';
const SESSION_TAB_BAR_CSS_PATH = 'vendor/deepseek-harness/packages/client/ui-workspace/src/client/SessionTabBar.module.css';
const APP_FRAME_CSS_PATH = 'vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css';
const SIDEBAR_ROOT_CSS_PATH = 'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css';
const HEADER_LEADING_CSS_PATH = 'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/HeaderLeadingControls.module.css';
const UI_THEME_STYLES_DIR = 'vendor/deepseek-harness/packages/client/ui-theme/src/styles';
const HARNESS_CHROME_INJECT_PATH = 'src/main/harness-chrome-inject.js';
const MAIN_CHROME_PATH = 'src/main/chrome.js';
const CONVERSATION_ROOT_CSS_PATH = 'vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css';
const SIDEBAR_RIGHT_CSS_PATH = 'vendor/deepseek-harness/packages/client/ui-sidebar-right/src/client/shell/SidebarRight.module.css';
const ACP_SETTINGS_STYLES_PATH = 'dsh-acp/client-src/styles-settings.js';
const ACP_RAW_COLOR_RE = /(?:#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\s*\(|\bcolor-mix\s*\((?!\s*in\s+[\w-]+(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?\s*,\s*(?:\d+(?:\.\d+)?%\s+)?(?:var\(--[\w-]+\)|transparent|currentcolor)(?:\s+\d+(?:\.\d+)?%)?\s*,\s*(?:\d+(?:\.\d+)?%\s+)?(?:var\(--[\w-]+\)|transparent|currentcolor)(?:\s+\d+(?:\.\d+)?%)?\s*\)))/i;
const CSS_NESTED_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|document)\b/i;
const COLOR_OR_BRAND_DECL_RE = /(?:^|;)\s*(?:(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left))?-color|outline-color|fill|stroke|box-shadow)\s*:|--(?:dsw|dsh)-(?:alias|specific|chrome|sidebar|workspace|panel|composer|brand|theme|surface|gradient|shadow|accent)[\w-]*\s*:|--[\w-]+\s*:[^;]*(?:#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix|linear-gradient|radial-gradient|conic-gradient)\s*\())/i;
const ASYMMETRIC_PADDING_ALLOWLIST = new Map([
  // Classic bottom-underlined view tab strip (`padding: 0 0 11px` reserves room for the 2px ::after bar).
  [CONVERSATION_ROOT_CSS_PATH, new Set(['.tab'])],
]);
const FOCUS_OUTLINE_EXTRA_PATHS = [
  'vendor/dsh-whale/src/client/styles/bots.css',
  'vendor/deepseek-harness/packages/client/ui-settings-models/src/client/OnboardingModal.module.css',
];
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

/** @typedef {import('./lib/vendor-fork-guards.mjs').ForkVerificationStats} ForkVerificationStats */

/** @param {string} r */
function isIgnoredDesignAsset(r) {
  return r.includes('/node_modules/')
    || r.startsWith('src/renderer/whale-ui/')
    || r.startsWith('src/renderer/launcher-ui/')
    || r.startsWith('mobile/web/whale-ui/')
    || r.startsWith('src/renderer/pet-live2d/ort/')
    || r === 'src/renderer/pet-live2d/anime4k.js';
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
 * Report compact single-line rules with asymmetric vertical padding in either direction.
 * @param {string} relPath
 * @param {string} cssText
 * @param {string[]} violations
 */
function reportSingleLineVerticalAsymmetry(relPath, cssText, violations) {
  const allowlist = ASYMMETRIC_PADDING_ALLOWLIST.get(relPath);
  for (const { selector, top, bottom, direction } of findAsymmetricSingleLinePadding(cssText, { allowlist })) {
    const reason = direction === 'downward'
      ? `downward asymmetric vertical padding (padding-top: ${top} > padding-bottom: ${bottom}) on single-line "${selector}" pushes glyphs below optical center`
      : `upward asymmetric vertical padding (padding-bottom: ${bottom} > padding-top: ${top}) on single-line "${selector}" shifts CJK glyphs above adjacent icons`;
    fail(violations, relPath, reason);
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
  reportSingleLineVerticalAsymmetry(relPath, text, violations);
}

/**
 * Collect every `vendor/deepseek-harness/packages/client/<pkg>/src` directory present under `root`.
 * @param {string} root
 * @returns {string[]}
 */
function collectHarnessClientSrcDirs(root) {
  const clientRoot = join(root, HARNESS_CLIENT_PACKAGES_DIR);
  if (!existsSync(clientRoot)) return [];
  /** @type {string[]} */
  const dirs = [];
  for (const entry of readdirSync(clientRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue;
    const srcDir = join(clientRoot, entry.name, 'src');
    if (existsSync(srcDir)) dirs.push(srcDir);
  }
  return dirs;
}

/**
 * Split a comma-separated CSS selector list at top-level commas.
 * @param {string} selectorList
 * @returns {string[]}
 */
function splitTopLevelSelectors(selectorList) {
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
function skipCssBalancedBraces(css, start) {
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
function findCssHeaderEnd(css, start) {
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
function extractCssStyleRules(css) {
  /** @type {Array<{ selector: string, body: string }>} */
  const rules = [];
  const n = css.length;
  /** @param {number} start */
  const scanBlock = (start) => {
    let pos = start;
    while (pos < n) {
      while (pos < n && /[\s;]/.test(css[pos])) pos += 1;
      if (pos >= n || css[pos] === '}') return pos + 1;
      const headerStart = pos;
      pos = findCssHeaderEnd(css, pos);
      if (pos >= n) return pos;
      if (css[pos] === ';') { pos += 1; continue; }
      if (css[pos] === '}') return pos + 1;
      const header = css.slice(headerStart, pos).trim();
      pos += 1;
      if (header.startsWith('@')) {
        pos = CSS_NESTED_AT_RULE_RE.test(header) ? scanBlock(pos) : skipCssBalancedBraces(css, pos);
        continue;
      }
      const bodyStart = pos;
      pos = skipCssBalancedBraces(css, pos);
      const body = css.slice(bodyStart, pos - 1);
      if (header) rules.push({ selector: header, body });
    }
    return pos;
  };
  scanBlock(0);
  return rules;
}

/**
 * Strip JS single-line and block comments for static source checks.
 * @param {string} source
 * @returns {string}
 */
function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkAppFrameSsot(root, violations) {
  const appFrameAbs = join(root, APP_FRAME_CSS_PATH);
  if (!existsSync(appFrameAbs)) return;
  const css = stripCssComments(read(appFrameAbs));
  if (!/var\(--dsh-desktop-topbar-height\b/.test(css)) {
    fail(violations, APP_FRAME_CSS_PATH, 'must consume --dsh-desktop-topbar-height SSOT token');
  }
  for (const { selector, body } of extractCssStyleRules(css)) {
    if (!body.includes('--dsh-chrome-topbar-pattern')) continue;
    for (const rawSel of splitTopLevelSelectors(selector)) {
      const sel = rawSel.replace(/\s+/g, ' ').trim();
      if (sel.includes(':not([data-desktop-tabs])') && /\.sidebarCol\b/.test(sel)) {
        fail(violations, APP_FRAME_CSS_PATH, 'classic .frame:not([data-desktop-tabs]) .sidebarCol must not mount --dsh-chrome-topbar-pattern');
      }
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkSidebarRootSsot(root, violations) {
  const sidebarRootAbs = join(root, SIDEBAR_ROOT_CSS_PATH);
  if (!existsSync(sidebarRootAbs)) return;
  const css = stripCssComments(read(sidebarRootAbs));
  for (const token of ['--dsh-desktop-topbar-height', '--dsh-sidebar-top-control-size', '--dsh-sidebar-top-control-gap']) {
    if (!new RegExp(`var\\(${token}\\b`).test(css)) {
      fail(violations, SIDEBAR_ROOT_CSS_PATH, `must consume ${token} SSOT token`);
    }
  }
  for (const { selector, body } of extractCssStyleRules(css)) {
    if (!/(?:^|;)\s*background(?:-color|-image)?\s*:/i.test(body)) continue;
    for (const rawSel of splitTopLevelSelectors(selector)) {
      const sel = rawSel.replace(/\s+/g, ' ').trim();
      const isRootTabsFork = /\.root\b[^\s,{]*\[data-desktop-tabs-active\]/.test(sel)
        || /\[data-desktop-tabs-active\][^{]*\.root\b/.test(sel);
      if (isRootTabsFork && !/(?<!:not\()\[data-phone\]/.test(sel)) {
        fail(violations, SIDEBAR_ROOT_CSS_PATH, `non-phone .root must not fork background by [data-desktop-tabs-active] ("${sel}")`);
      }
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkHeaderLeadingSsot(root, violations) {
  const headerLeadingAbs = join(root, HEADER_LEADING_CSS_PATH);
  if (!existsSync(headerLeadingAbs)) return;
  const css = stripCssComments(read(headerLeadingAbs));
  for (const token of ['--dsh-sidebar-top-control-size', '--dsh-sidebar-top-control-gap']) {
    if (!new RegExp(`var\\(${token}\\b`).test(css)) {
      fail(violations, HEADER_LEADING_CSS_PATH, `must consume ${token} SSOT token`);
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkElectronChromeSsot(root, violations) {
  const injectAbs = join(root, HARNESS_CHROME_INJECT_PATH);
  if (existsSync(injectAbs)) {
    const code = stripJsComments(read(injectAbs));
    const hasHeightFork = /\bCLASSIC_(?:CAPTION_HEIGHT|CONTROL_HEIGHT|EDGE_Y)\b/.test(code)
      || /(?:isDesktopTabsMode\(\)|desktopTabs)[^;\n]*\?\s*(?:CAPTION_HEIGHT|40)\s*:\s*44\b/.test(code)
      || /(?:isDesktopTabsMode\(\)|desktopTabs)[^;\n]*\?\s*(?:CONTROL_HEIGHT|28)\s*:\s*30\b/.test(code);
    if (hasHeightFork) {
      fail(violations, HARNESS_CHROME_INJECT_PATH, 'forbidden Classic vs Tabs chrome height fork (40/44 or 28/30); keep unified 40px/28px SSOT');
    }
    if (
      !/\bconst\s+CAPTION_HEIGHT\s*=\s*40\b/.test(code)
      || !/\bconst\s+CONTROL_WIDTH\s*=\s*28\b/.test(code)
      || !/\bconst\s+CONTROL_HEIGHT\s*=\s*28\b/.test(code)
    ) {
      fail(violations, HARNESS_CHROME_INJECT_PATH, 'must define unified CAPTION_HEIGHT = 40 and square CONTROL_WIDTH = 28 / CONTROL_HEIGHT = 28');
    }
    const rootThemeAttrs = /\bconst\s+ROOT_THEME_ATTRS\s*=\s*\[([^\]]*)\]/.exec(code);
    if (!rootThemeAttrs || !/['"]data-dsh-theme['"]/.test(rootThemeAttrs[1])) {
      fail(violations, HARNESS_CHROME_INJECT_PATH, 'ROOT_THEME_ATTRS must include "data-dsh-theme"');
    }
  }

  const chromeAbs = join(root, MAIN_CHROME_PATH);
  if (existsSync(chromeAbs)) {
    const code = stripJsComments(read(chromeAbs));
    const hasTrafficLightFork = /\bMAC_(?:CLASSIC|TABS)_TRAFFIC_LIGHT_Y\b/.test(code)
      || /desktopTabs[^;\n]*\?\s*13\s*:\s*18\b/.test(code)
      || /trafficLightPosition[^;\n]*y:\s*18\b/.test(code)
      || /setWindowButtonPosition\([^)]*:\s*18\b/.test(code);
    if (hasTrafficLightFork) {
      fail(violations, MAIN_CHROME_PATH, 'forbidden macOS traffic light Y fork (13/18); keep unified y=13 across Tabs and Classic');
    }
  }
}

/**
 * Static Gate 1 (Cross-Package SSOT): enforce unified topbar/sidebar tokens,
 * zero 40/44 or 13/18 Electron mode forks, and unified L0 chrome surfaces.
 * @param {string} root
 * @param {string[]} violations
 */
function checkDesktopShellSsotInvariants(root, violations) {
  checkAppFrameSsot(root, violations);
  checkSidebarRootSsot(root, violations);
  checkHeaderLeadingSsot(root, violations);
  checkElectronChromeSsot(root, violations);
}

/**
 * Static Gate 2 (CSS Theme Scope): forbid any bare `:not([data-dsh-skin])`
 * color/gradient/brand token rule in `ui-theme/src/styles/*.css` unless
 * explicitly scoped to `[data-dsh-theme='deepseek']`.
 * @param {string} root
 * @param {string[]} violations
 */
function checkUiThemeSkinScope(root, violations) {
  const stylesDir = join(root, UI_THEME_STYLES_DIR);
  if (!existsSync(stylesDir)) return;
  for (const full of walk(stylesDir)) {
    const r = rel(root, full);
    if (!r.endsWith('.css')) continue;
    const css = stripCssComments(read(full));
    for (const { selector, body } of extractCssStyleRules(css)) {
      if (!COLOR_OR_BRAND_DECL_RE.test(body)) continue;
      for (const rawSel of splitTopLevelSelectors(selector)) {
        const sel = rawSel.replace(/\s+/g, ' ').trim();
        if (
          /:not\(\s*\[data-dsh-skin\]\s*\)/.test(sel)
          && !/\[data-dsh-theme\s*=\s*['"]?deepseek['"]?\s*\]/i.test(sel)
        ) {
          fail(
            violations,
            r,
            `forbidden bare :not([data-dsh-skin]) color/gradient/brand rule "${sel}" without [data-dsh-theme='deepseek'] scope`,
          );
        }
      }
    }
  }
}

/** @param {string} root @param {string[]} violations */
function checkAcpSettingsTokenHygiene(root, violations) {
  const abs = join(root, ACP_SETTINGS_STYLES_PATH);
  if (!existsSync(abs)) {
    const pkgPath = join(root, 'package.json');
    let isOfficial = false;
    if (existsSync(pkgPath)) {
      try { isOfficial = JSON.parse(read(pkgPath))?.name === 'deepseek-harness-desktop'; } catch { /* ignore */ }
    }
    if (existsSync(join(root, 'dsh-acp')) || isOfficial) {
      fail(violations, ACP_SETTINGS_STYLES_PATH, 'missing ACP settings styles file; cannot skip token hygiene check');
    }
    return;
  }
  const match = ACP_RAW_COLOR_RE.exec(stripCssComments(stripJsComments(read(abs))));
  if (match) {
    fail(violations, ACP_SETTINGS_STYLES_PATH, `forbidden hardcoded color literal "${match[0]}" in ACP settings styles; use --dsw-alias-* tokens`);
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkDesktopChromeSymmetry(root, violations) {
  const tabBarAbs = join(root, SESSION_TAB_BAR_CSS_PATH);
  if (existsSync(tabBarAbs)) {
    for (const msg of findSessionTabBarSymmetryViolations(read(tabBarAbs))) {
      fail(violations, SESSION_TAB_BAR_CSS_PATH, msg);
    }
  }
  const appFrameAbs = join(root, APP_FRAME_CSS_PATH);
  if (existsSync(appFrameAbs)) {
    for (const msg of findAppFrameTopbarSymmetryViolations(read(appFrameAbs))) {
      fail(violations, APP_FRAME_CSS_PATH, msg);
    }
  }
  const convAbs = join(root, CONVERSATION_ROOT_CSS_PATH);
  if (existsSync(convAbs)) {
    for (const msg of findDesktopSingleRowHeaderBorderViolations(read(convAbs), 'conversation')) {
      fail(violations, CONVERSATION_ROOT_CSS_PATH, msg);
    }
  }
  const rightAbs = join(root, SIDEBAR_RIGHT_CSS_PATH);
  if (existsSync(rightAbs)) {
    for (const msg of findDesktopSingleRowHeaderBorderViolations(read(rightAbs), 'sidebar-right')) {
      fail(violations, SIDEBAR_RIGHT_CSS_PATH, msg);
    }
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
  const extraScanDirs = [
    ...VERTICAL_SYMMETRY_EXTRA_DIRS.map((dir) => join(root, dir)),
    ...collectHarnessClientSrcDirs(root),
  ];
  for (const dirAbs of extraScanDirs) {
    for (const p of walk(dirAbs)) {
      const r = rel(root, p);
      if (isIgnoredDesignAsset(r) || !r.endsWith('.css')) continue;
      reportSingleLineVerticalAsymmetry(r, read(p), violations);
    }
  }
  checkDesktopChromeSymmetry(root, violations);
  checkDesktopShellSsotInvariants(root, violations);
  checkUiThemeSkinScope(root, violations);
  checkAcpSettingsTokenHygiene(root, violations);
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
      fail(violations, rel(root, p), 'keep project instructions in AGENTS.md');
    }
  }
  for (const p of walk(join(root, '.devin/skills'))) {
    if (p.endsWith('.md')) {
      fail(violations, rel(root, p), 'keep project instructions in AGENTS.md');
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

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkVendorModuleImports(root, violations) {
  const loaderPath = fileURLToPath(new URL('../src/shared/vendor-module-loader.js', import.meta.url));
  if (!existsSync(loaderPath)) return;
  const { auditMainVendorImports } = createRequire(import.meta.url)(loaderPath);
  for (const msg of auditMainVendorImports(root)) {
    violations.push(msg);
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
  const forkStats = checkForkMarkers(root, violations);
  checkDesignInvariants(root, violations);
  checkProductionUiCopy(root, violations);
  checkRetiredHttpRemote(root, violations);
  checkAgentContextBudget(root, violations);
  checkNodeVersionPin(root, violations);
  checkNoLeakedSecretsOrUserPaths(root, violations);
  checkCrossLayerCyclesAndRatchet(root, violations);
  checkBundledPluginTestsMapped(root, violations);
  checkVendorModuleImports(root, violations);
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
