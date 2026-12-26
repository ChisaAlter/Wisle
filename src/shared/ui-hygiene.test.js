'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..', '..');

const TOKEN_SOURCE_FILES = [
  'src/shared/dsh-webui-tokens.css',
  'mobile/web/tokens.css',
  'vendor/deepseek-harness/packages/client/ui-theme/src/client/index.ts',
];

const REQUIRED_FOCUS_RING_TOKENS = [
  '--dsw-focus-ring-width',
  '--dsw-focus-ring-offset',
  '--dsw-focus-ring-color',
];

const UI_THEME_STYLES_DIR = path.join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'client', 'ui-theme', 'src', 'styles');

const DYNAMIC_THEME_TOKENS = [
  '--dsw-alias-terminal-pane',
  '--dsw-font-family-composer',
  '--dsw-font-family-terminal',
  '--dsw-specific-wallpaper-overlay',
];

const FORBIDDEN_UNTRACKED_SET = new Set([
  'dsh-acp/client-src/option-control.js',
  'dsh-acp/client-src/styles-delegation.js',
  'dsh-acp/lib/http-transport.js',
  'dsh-acp/lib/shared-patterns.js',
  'dsh-acp/tools/runtime-build/antigravity.ts',
  'dsh-acp/tools/runtime-build/effect-bridge.ts',
  'dsh-acp/tools/runtime-build/notices-check.mjs',
]);

function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Collect all defined `--dsw-*` CSS custom property names from authoritative token sources.
 * @returns {Set<string>}
 */
function collectDefinedDswTokens() {
  const tokens = new Set(DYNAMIC_THEME_TOKENS);
  const sources = [];
  for (const rel of TOKEN_SOURCE_FILES) {
    const abs = path.join(ROOT, rel);
    if (fs.existsSync(abs)) sources.push(fs.readFileSync(abs, 'utf8'));
  }
  if (fs.existsSync(UI_THEME_STYLES_DIR)) {
    for (const entry of fs.readdirSync(UI_THEME_STYLES_DIR)) {
      if (entry.endsWith('.css')) {
        sources.push(fs.readFileSync(path.join(UI_THEME_STYLES_DIR, entry), 'utf8'));
      }
    }
  }
  const declRe = /(--dsw-[a-z0-9-]+)\s*[:'"]/gi;
  for (const text of sources) {
    for (const match of text.matchAll(declRe)) {
      tokens.add(match[1]);
    }
  }
  return tokens;
}

/**
 * Scan one stylesheet or embedded CSS string for undefined `--dsw-*` var() lookups.
 * Skips `--dsw-*` variables locally declared within the same stylesheet.
 * @param {string} source
 * @param {Set<string>} definedTokens
 * @returns {string[]}
 */
function scanUndefinedDswTokens(source, definedTokens) {
  const clean = stripCssComments(source);
  const localDefined = new Set();
  for (const m of clean.matchAll(/(--dsw-[a-z0-9-]+)\s*:/gi)) {
    localDefined.add(m[1]);
  }
  const violations = [];
  // Require direct var(--dsw-*) without an explicit fallback comma to resolve
  // cleanly; fallback values inside var(--dsw-missing, fallback) still check
  // any nested var(--dsw-*) token via this loop.
  const varRe = /var\(\s*(--dsw-[a-z0-9-]+)\s*([,)])/gi;
  for (const m of clean.matchAll(varRe)) {
    const token = m[1];
    const delim = m[2];
    if (delim === ',' && (token === '--dsw-font' || token === '--dsw-font-mono')) {
      continue;
    }
    if (!definedTokens.has(token) && !localDefined.has(token)) {
      const line = clean.slice(0, m.index).split('\n').length;
      violations.push(`line ${line}: undefined token ${token}${delim === ',' ? ' (with fallback)' : ''}`);
    }
  }
  return violations;
}

/**
 * Scan CSS text for forbidden intermediate font weights 550 / 650.
 * @param {string} source
 * @returns {string[]}
 */
function scanForbiddenFontWeights(source) {
  const clean = stripCssComments(source);
  const violations = [];
  const weightRe = /font-weight\s*:\s*(550|650)\b/gi;
  for (const m of clean.matchAll(weightRe)) {
    const line = clean.slice(0, m.index).split('\n').length;
    violations.push(`line ${line}: forbidden font-weight ${m[1]}`);
  }
  return violations;
}

/**
 * Scan switch checked styling rules so checked tracks never revert to blue accent colors.
 * @param {string} source
 * @returns {string[]}
 */
function scanBlueSwitches(source) {
  const clean = stripCssComments(source);
  const violations = [];
  const blockRe = /([^{}]*(?:\.toggle|\.switch|\.dshc-switch|\.dsh-bots-switch|\.pj-switch-fallback|\.controlTrack|\.checkbox-row\s+input|role=["']switch["']|:checked\s*\+\s*\.(?:track|switch-ui))[^}]*)\{([^}]*)\}/gi;
  for (const m of clean.matchAll(blockRe)) {
    const selector = m[1].trim();
    const body = m[2];
    if (!/checked|\[aria-checked=['"]?true|data-checked|data-on=['"]?true|is-on/i.test(selector)) continue;
    if (/(--dsw-alias-state-business-primary|--dsw-alias-brand-primary|--dsw-alias-label-primary(?![a-z0-9-])|#3b82f6|rgb\(\s*59\s*,\s*130\s*,\s*246\s*\))/i.test(body)) {
      const line = clean.slice(0, m.index).split('\n').length;
      violations.push(`line ${line}: blue checked switch in "${selector}"`);
    }
  }
  return violations;
}

/**
 * Scan CSS text for bare `outline: none` / `outline: 0` rules that lack a matching `:focus-visible` indicator.
 * @param {string} source
 * @returns {string[]}
 */
function scanBareOutlineSuppressions(source) {
  const clean = stripCssComments(source);
  const blockRe = /([^{}@;]+)\{([^{}]*)\}/g;
  const suppressRe = /(?:^|[;\s])outline\s*:\s*(?:none|0(?:px)?)\b/i;
  const focusVisibleBases = new Set();
  const delegatedFocusVisibleBases = new Set();
  const blocks = [];
  for (const m of clean.matchAll(blockRe)) {
    const selector = m[1].trim();
    const body = m[2];
    if (!selector || /^(?:from|to|\d+%)$/.test(selector)) continue;
    blocks.push({ selector, body, index: m.index });
    const suppresses = suppressRe.test(body);
    const hasVisualReplacement = /\b(?:box-shadow|stroke)\s*:/i.test(body);
    if (suppresses && !hasVisualReplacement) continue;
    for (const sel of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (/:not\(\s*:focus-visible\s*\)/i.test(sel) || !/:focus-visible\b/i.test(sel)) continue;
      for (const dm of sel.matchAll(/:has\(\s*(?:[>+~]\s*)?([^(),]+?):focus-visible\b/gi)) {
        const delegated = dm[1].replace(/\s+/g, ' ').trim();
        if (delegated) delegatedFocusVisibleBases.add(delegated);
      }
      const base = sel.replace(/:focus-visible\b/gi, '').replace(/\s+/g, ' ').trim();
      if (base) focusVisibleBases.add(base);
    }
  }
  const violations = [];
  for (const { selector, body, index } of blocks) {
    if (!suppressRe.test(body)) continue;
    const hasVisualReplacement = /\b(?:box-shadow|stroke)\s*:/i.test(body);
    for (const sel of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (/:not\(\s*:focus-visible\s*\)/i.test(sel) || /:focus-within\b/i.test(sel)) continue;
      if (/:focus-visible\b/i.test(sel) && hasVisualReplacement) continue;
      const base = sel.replace(/:focus\b/gi, '').replace(/\s+/g, ' ').trim();
      const focusVisibleBase = sel.replace(/:focus(?:-visible)?\b/gi, '').replace(/\s+/g, ' ').trim();
      if (focusVisibleBases.has(base) || delegatedFocusVisibleBases.has(focusVisibleBase)) continue;
      const line = clean.slice(0, index).split('\n').length;
      violations.push(`line ${line}: bare outline suppression on "${sel.replace(/\s+/g, ' ')}"`);
    }
  }
  return violations;
}

/**
 * Scan CSS text for non-scrollbar rules that combine transparent inline borders
 * (`border-inline*` / `border-left` / `border-right` with `transparent`) with
 * `background-clip: padding-box` (either in the same block or inherited via a
 * shared class name in the same stylesheet). When paired with outer `box-shadow`,
 * this detaches the shadow from the painted card fill and leaves dark side lines.
 * @param {string} source
 * @returns {string[]}
 */
function scanTransparentBorderPaddingClip(source) {
  const clean = stripCssComments(source);
  const blockRe = /([^{}@;]+)\{([^{}]*)\}/g;
  const transparentInlineBorderRe = /\bborder-(?:inline(?:-(?:start|end))?|left|right)\s*:[^;]*\btransparent\b/i;
  const paddingBoxClipRe = /\bbackground-clip\s*:\s*padding-box\b/i;
  const blocks = [];
  const paddingBoxClasses = new Set();

  for (const m of clean.matchAll(blockRe)) {
    const selector = m[1].trim();
    const body = m[2];
    if (!selector || /^(?:from|to|\d+%)$/.test(selector)) continue;
    blocks.push({ selector, body, index: m.index });
    if (!paddingBoxClipRe.test(body)) continue;
    for (const sel of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (/::-webkit-scrollbar/i.test(sel)) continue;
      for (const cm of sel.matchAll(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g)) {
        paddingBoxClasses.add(cm[0]);
      }
    }
  }

  const violations = [];
  for (const { selector, body, index } of blocks) {
    if (!transparentInlineBorderRe.test(body)) continue;
    const sameBlockClip = paddingBoxClipRe.test(body);
    for (const sel of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (/::-webkit-scrollbar/i.test(sel)) continue;
      const inheritsClip = sameBlockClip || [...sel.matchAll(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g)].some((cm) => paddingBoxClasses.has(cm[0]));
      if (!inheritsClip) continue;
      const line = clean.slice(0, index).split('\n').length;
      violations.push(`line ${line}: transparent inline border + background-clip: padding-box on "${sel.replace(/\s+/g, ' ')}"`);
    }
  }
  return violations;
}

function collectFilesRecursive(startDir, predicate, out = []) {
  if (!fs.existsSync(startDir)) return out;
  for (const entry of fs.readdirSync(startDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'lib' || entry.name === 'dist' || entry.name === 'tests') continue;
    const full = path.join(startDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, predicate, out);
    } else {
      const rel = toPosixRel(full);
      if (!FORBIDDEN_UNTRACKED_SET.has(rel) && predicate(rel, full)) {
        out.push({ rel, full });
      }
    }
  }
  return out;
}

test('CSS hygiene scanners reject planted violations (negative controls)', () => {
  const tokens = new Set(['--dsw-alias-bg-base']);
  assert.equal(scanUndefinedDswTokens('.x { color: var(--dsw-alias-missing-xyz); }', tokens).length, 1);
  assert.equal(scanUndefinedDswTokens('.x { --dsw-local-foo: 1px; gap: var(--dsw-local-foo); }', tokens).length, 0);
  assert.equal(scanForbiddenFontWeights('.x { font-weight: 550; } .y { font-weight: 650; }').length, 2);
  assert.equal(scanForbiddenFontWeights('.x { font-weight: 500; } .y { font-weight: 600; }').length, 0);
  assert.equal(scanBlueSwitches('.toggle input:checked + .track { background: var(--dsw-alias-state-business-primary); }').length, 1);
  assert.equal(scanBlueSwitches('.toggle input:checked + .track { background: #3b82f6; }').length, 1);
  assert.equal(scanBlueSwitches('.toggle input:checked + .track { background: var(--dsw-alias-brand-primary); }').length, 1);
  assert.equal(scanBlueSwitches(".controlTrack[data-on='true'] { background: var(--dsw-alias-label-primary); }").length, 1);
  assert.equal(scanBlueSwitches('.toggle input:checked + .track { background: var(--dsw-alias-switch-track-checked); }').length, 0);
  assert.equal(scanBareOutlineSuppressions('.bad { outline: none; } .bad2 { outline: 0; }').length, 2);
  assert.equal(scanBareOutlineSuppressions('.ok:focus:not(:focus-visible) { outline: none; } .ok:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); }').length, 0);
  assert.equal(scanBareOutlineSuppressions('.ok:focus { outline: none; } .ok:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); }').length, 0);
  assert.equal(
    scanTransparentBorderPaddingClip('.row { border-inline: 3px solid transparent; background-clip: padding-box; }').length,
    1,
  );
  assert.equal(
    scanTransparentBorderPaddingClip('.row { background-clip: padding-box; } .row.card { border-inline: var(--dsh-sidebar-paint-inset) solid transparent; }').length,
    1,
  );
  assert.equal(
    scanTransparentBorderPaddingClip('.row { margin-inline: 3px; } .row.selected { box-shadow: 0 1px 4px rgba(0, 0, 0, 0.1); }').length,
    0,
  );
  assert.equal(
    scanTransparentBorderPaddingClip('.scroller::-webkit-scrollbar-thumb { border-inline: 3px solid transparent; background-clip: padding-box; }').length,
    0,
  );
});

test('standalone shell token stylesheets define shared --dsw-focus-ring-* tokens in light and dark themes', () => {
  for (const rel of ['src/shared/dsh-webui-tokens.css', 'mobile/web/tokens.css']) {
    const css = stripCssComments(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    const rootMatch = /:root\s*\{([\s\S]*?)\}/.exec(css);
    assert.ok(rootMatch, `${rel} defines :root`);
    const darkMatch = /html\[data-ds-dark-theme\]\s*,\s*body\[data-ds-dark-theme\]\s*\{([\s\S]*?)\}/.exec(css);
    assert.ok(darkMatch, `${rel} defines dark theme block`);
    for (const token of REQUIRED_FOCUS_RING_TOKENS) {
      assert.match(rootMatch[1], new RegExp(`${token}\\s*:`), `${rel} light theme defines ${token}`);
      assert.match(darkMatch[1], new RegExp(`${token}\\s*:`), `${rel} dark theme defines ${token}`);
    }
    assert.match(css, /:focus-visible\s*\{[^}]*--dsw-focus-ring-color/s, `${rel} defines baseline :focus-visible color`);
    assert.match(css, /:focus-visible\s*\{[^}]*--dsw-focus-ring-width/s, `${rel} defines baseline :focus-visible width`);
  }
});

test('standalone shells, Whale Bots, and OnboardingModal contain no bare outline: none/0 suppressions', () => {
  const focusTargets = [
    'src/renderer/approval-popup.css',
    'src/renderer/update-dialog.css',
    'mobile/web/app.css',
    'vendor/dsh-whale/src/client/styles/bots.css',
    'vendor/deepseek-harness/packages/client/ui-settings-models/src/client/OnboardingModal.module.css',
  ];
  const violations = [];
  for (const rel of focusTargets) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const msg of scanBareOutlineSuppressions(content)) {
      violations.push(`${rel}: ${msg}`);
    }
  }
  const petHtml = fs.readFileSync(path.join(ROOT, 'src/renderer/pet-live2d.html'), 'utf8');
  for (const m of petHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const msg of scanBareOutlineSuppressions(m[1])) {
      violations.push(`src/renderer/pet-live2d.html: ${msg}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('all --dsw-* tokens referenced by renderer, client package, and plugin stylesheets are defined', () => {
  const defined = collectDefinedDswTokens();
  assert.ok(defined.has('--dsw-alias-bg-base'));
  assert.ok(defined.has('--dsw-alias-brand-primary'));
  assert.ok(defined.has('--dsw-radius-md'));

  const targets = [
    ...collectFilesRecursive(path.join(ROOT, 'src', 'renderer'), (rel) =>
      rel.endsWith('.css') && !rel.startsWith('src/renderer/whale-ui/')),
    ...collectFilesRecursive(path.join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'client'), (rel) =>
      rel.includes('/src/') && rel.endsWith('.css')),
    ...collectFilesRecursive(path.join(ROOT, 'vendor', 'dsh-usage-panel', 'src'), (rel) => rel.endsWith('.ts') || rel.endsWith('.tsx') || rel.endsWith('.css')),
    ...collectFilesRecursive(path.join(ROOT, 'vendor', 'dsh-im', 'plugin-src', 'client'), (rel) => rel.endsWith('.js') || rel.endsWith('.css')),
    ...collectFilesRecursive(path.join(ROOT, 'vendor', 'dsh-remote', 'plugin-src', 'client'), (rel) => rel.endsWith('.js') || rel.endsWith('.jsx') || rel.endsWith('.css')),
    ...collectFilesRecursive(path.join(ROOT, 'vendor', 'dsh-cloud', 'client-src'), (rel) => rel.endsWith('.js') || rel.endsWith('.css')),
    ...collectFilesRecursive(path.join(ROOT, 'vendor', 'dsh-whale', 'src', 'client'), (rel) => rel.endsWith('.css')),
    ...collectFilesRecursive(path.join(ROOT, 'dsh-acp', 'client-src'), (rel) => rel.endsWith('.js') || rel.endsWith('.css')),
  ];

  const allViolations = [];
  for (const { rel, full } of targets) {
    const content = fs.readFileSync(full, 'utf8');
    for (const msg of scanUndefinedDswTokens(content, defined)) {
      allViolations.push(`${rel}: ${msg}`);
    }
    for (const msg of scanForbiddenFontWeights(content)) {
      allViolations.push(`${rel}: ${msg}`);
    }
  }
  assert.deepEqual(allViolations, []);
});

test('all canonical switch stylesheets keep monochrome checked tracks (no blue regression)', () => {
  const switchFiles = [
    'src/launcher-ui/src/styles/tokens.css',
    'src/renderer/update-center.css',
    'src/renderer/bg-desktop-panel.css',
    'vendor/deepseek-harness/packages/client/ui-primitives/src/client/Switch.module.css',
    'vendor/deepseek-harness/packages/client/ui-trajectory/src/client/TrajectoryToolbar.module.css',
    'vendor/dsh-whale/src/client/styles/bots-panels.css',
  ];
  const violations = [];
  for (const rel of switchFiles) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const content = fs.readFileSync(full, 'utf8');
    for (const msg of scanBlueSwitches(content)) {
      violations.push(`${rel}: ${msg}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('AgentPresetLabel stays transparent static chrome without a pill fill', () => {
  const css = fs.readFileSync(
    path.join(ROOT, 'vendor/deepseek-harness/packages/client/ui-agent-preset/src/client/AgentPresetLabel.module.css'),
    'utf8',
  );
  assert.match(css, /background:\s*transparent\s*;/);
  assert.doesNotMatch(css, /--dsw-alias-interactive-bg-hover/);
});

test('dsh-cloud keeps local sessions free of header handoff buttons and sidebar local pills', () => {
  const src = fs.readFileSync(
    path.join(ROOT, 'vendor/dsh-cloud/client-src/hybrid-session-controller.js'),
    'utf8',
  );
  const badgeStart = src.indexOf('function resolveSessionBadgeKind');
  assert.ok(badgeStart >= 0, 'resolveSessionBadgeKind present');
  const badgeEnd = src.indexOf('export function createSessionRowBadge', badgeStart);
  assert.ok(badgeEnd > badgeStart, 'createSessionRowBadge present');
  const badgeSlice = src.slice(badgeStart, badgeEnd);
  assert.doesNotMatch(badgeSlice, /return\s+['"]local['"]/);
  assert.match(badgeSlice, /if\s*\(!decoded\)\s*return\s+null/);
  const handoffStart = src.indexOf('export function createSessionHandoffActions');
  assert.ok(handoffStart >= 0, 'createSessionHandoffActions present');
  const handoffSlice = src.slice(handoffStart);
  assert.match(handoffSlice, /if\s*\(!decoded\)\s*return\s+null/);
});

test('shared --dsw-target-size-* tokens are defined across token sheets and applied to compact surfaces', () => {
  const tokenFiles = [
    'vendor/deepseek-harness/packages/client/ui-theme/src/styles/base.css',
    'src/shared/dsh-webui-tokens.css',
    'mobile/web/tokens.css',
  ];
  for (const rel of tokenFiles) {
    const css = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(css, /--dsw-target-size-min:\s*24px\s*;/, `${rel} defines --dsw-target-size-min`);
    assert.match(css, /--dsw-target-size-touch:\s*44px\s*;/, `${rel} defines --dsw-target-size-touch`);
  }

  const petHtml = fs.readFileSync(path.join(ROOT, 'src/renderer/pet-live2d.html'), 'utf8');
  assert.match(petHtml, /#pet-chat\s+\.pc-x,\s*#pet-chat\s+\.pc-tool[\s\S]*?min-width:\s*var\(--dsw-target-size-min\)/);
  assert.match(petHtml, /#pet-chat\s+\.pc-x,\s*#pet-chat\s+\.pc-tool[\s\S]*?min-height:\s*var\(--dsw-target-size-min\)/);

  const termCss = fs.readFileSync(path.join(ROOT, 'vendor/deepseek-harness/packages/client/ui-user-terminal/src/client/TerminalWorkspace.module.css'), 'utf8');
  assert.match(termCss, /\.sessionClose::before[\s\S]*?min-width:\s*var\(--dsw-target-size-min\)/);
  assert.match(termCss, /\.sessionClose::before[\s\S]*?min-height:\s*var\(--dsw-target-size-min\)/);

  const diffPanelCss = fs.readFileSync(path.join(ROOT, 'vendor/deepseek-harness/packages/client/ui-diff/src/client/DiffPanel.module.css'), 'utf8');
  assert.match(diffPanelCss, /\.action\s*\{[\s\S]*?min-height:\s*var\(--dsw-target-size-min\)/);
  assert.match(diffPanelCss, /\.hunkAction\s*\{[\s\S]*?min-height:\s*var\(--dsw-target-size-min\)/);

  const reviewDiffCss = fs.readFileSync(path.join(ROOT, 'vendor/deepseek-harness/packages/client/ui-primitives/src/client/ReviewDiff.module.css'), 'utf8');
  assert.match(reviewDiffCss, /\.lineCommentBtn::before[\s\S]*?min-width:\s*var\(--dsw-target-size-min\)/);
  assert.match(reviewDiffCss, /\.lineCommentBtn::before[\s\S]*?min-height:\s*var\(--dsw-target-size-min\)/);

  const botsCss = fs.readFileSync(path.join(ROOT, 'vendor/dsh-whale/src/client/styles/bots.css'), 'utf8');
  assert.match(botsCss, /\.dsh-bots-icon-btn-sm\s*\{[\s\S]*?width:\s*var\(--dsw-target-size-min\)/);
  assert.match(botsCss, /\.dsh-bots-preview-item\s*\{[\s\S]*?min-width:\s*var\(--dsw-target-size-min\)/);

  const botsBundle = fs.readFileSync(path.join(ROOT, 'vendor/dsh-whale/client/client.js'), 'utf8');
  assert.ok(botsBundle.includes('--dsw-target-size-min'), 'rebuilt dsh-whale client.js includes --dsw-target-size-min');

  const mobileCss = fs.readFileSync(path.join(ROOT, 'mobile/web/app.css'), 'utf8');
  assert.match(mobileCss, /\.conn-retry\s*\{[\s\S]*?min-height:\s*var\(--dsw-target-size-min\)/);
  assert.match(mobileCss, /\.slider\s*\{[\s\S]*?height:\s*var\(--dsw-target-size-touch\)/);
  assert.match(mobileCss, /\.slider::-webkit-slider-thumb\s*\{[\s\S]*?width:\s*var\(--dsw-target-size-min\)/);
  assert.match(mobileCss, /\.slider::-moz-range-thumb\s*\{[\s\S]*?width:\s*var\(--dsw-target-size-min\)/);
  assert.match(mobileCss, /\.crumb\s*\{[\s\S]*?min-width:\s*var\(--dsw-target-size-min\)/);
});

test('every desktop renderer HTML shell has a non-empty <title> and key shells expose <main> and <h1>', () => {
  const htmlFiles = fs.readdirSync(path.join(ROOT, 'src', 'renderer'))
    .filter((name) => name.endsWith('.html'))
    .sort();
  assert.ok(htmlFiles.length > 0, 'expected renderer HTML files');

  const missingTitles = [];
  for (const name of htmlFiles) {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', name), 'utf8');
    const titleMatch = html.match(/<title\b[^>]*>([^<]*)<\/title>/i);
    if (!titleMatch || titleMatch[1].trim().length === 0) {
      missingTitles.push(name);
    }
  }
  assert.deepEqual(missingTitles, [], `renderer HTML files missing non-empty <title>: ${missingTitles.join(', ')}`);

  const launcherHtml = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'launcher.html'), 'utf8');
  assert.match(launcherHtml, /<div\s+id=["']launcher-root["']\s*>/i, 'launcher.html must expose #launcher-root mount');
  const launcherAppShell = fs.readFileSync(path.join(ROOT, 'src', 'launcher-ui', 'src', 'components', 'AppShell.tsx'), 'utf8');
  assert.match(launcherAppShell, /<main\b/i, 'AppShell.tsx must expose a <main> landmark');
  assert.match(launcherAppShell, /<h1\b/i, 'AppShell.tsx must expose an <h1> heading');

  for (const name of ['boot.html', 'bg-desktop-panel.html', 'update-dialog.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', name), 'utf8');
    assert.match(html, /<main\b/i, `${name} must expose a <main> landmark`);
    assert.match(html, /<h1\b/i, `${name} must expose an <h1> heading`);
  }
});

test('sidebar rows, panel entries, and bot cards avoid transparent inline borders with padding-box clipping', () => {
  const shadowedInsetFiles = [
    'vendor/deepseek-harness/packages/client/ui-workspace/src/client/rows/Rows.module.css',
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css',
    'vendor/dsh-whale/src/client/styles/bots.css',
  ];
  const violations = [];
  for (const rel of shadowedInsetFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const msg of scanTransparentBorderPaddingClip(content)) {
      violations.push(`${rel}: ${msg}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('desktop and mobile status-indicator primitives stay in sync', () => {
  const sharedStatus = require('./status-indicator');
  const mobileStatus = require('../../mobile/web/ui/status-indicator.js');
  assert.deepEqual([...sharedStatus.STATUS_STATES], [...mobileStatus.STATUS_STATES]);
  for (const state of sharedStatus.STATUS_STATES) {
    assert.deepEqual(sharedStatus.getStatusMeta(state), mobileStatus.getStatusMeta(state));
  }
});
