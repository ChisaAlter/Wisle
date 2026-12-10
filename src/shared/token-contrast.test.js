'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..', '..');

const WCAG_AA_NORMAL_TEXT = 4.5;

// Mobile intentionally keeps rgba() fallbacks for WebViews without color-mix()
// and a lighter blur radius for mobile GPU budgets.
const ALLOWED_MOBILE_TOKEN_OVERRIDES = new Set([
  '--dsw-menu-backdrop-filter',
  '--dsw-specific-input-major',
  '--dsw-specific-menu',
]);

function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Parse a CSS color string (`rgb(...)`, `rgba(...)`, `#rgb`, `#rrggbb`) into `[r, g, b, a]`.
 * @param {string} raw
 * @returns {[number, number, number, number]}
 */
function parseCssColor(raw) {
  const s = raw.trim();
  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(s);
  if (rgbMatch) {
    return [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
      rgbMatch[4] === undefined ? 1 : Number(rgbMatch[4]),
    ];
  }
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        1,
      ];
    }
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      1,
    ];
  }
  throw new Error(`Unsupported CSS color format: "${raw}"`);
}

/**
 * Composite foreground `[r, g, b, a]` over opaque background `[r, g, b, 1]`.
 * @param {[number, number, number, number]} fg
 * @param {[number, number, number, number]} bg
 * @param {number} [extraAlpha]
 * @returns {[number, number, number, number]}
 */
function compositeOver(fg, bg, extraAlpha = 1) {
  const alpha = Math.max(0, Math.min(1, fg[3] * extraAlpha));
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
    1,
  ];
}

/**
 * WCAG 2.1 relative luminance for an opaque sRGB color `[r, g, b]`.
 * @param {[number, number, number, number?]} color
 * @returns {number}
 */
function relativeLuminance(color) {
  const linear = [color[0], color[1], color[2]].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/**
 * WCAG 2.1 contrast ratio between two opaque sRGB colors.
 * @param {[number, number, number, number?]} c1
 * @param {[number, number, number, number?]} c2
 * @returns {number}
 */
function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Parse custom property declarations inside `:root` and dark-theme blocks.
 * @param {string} cssText
 * @returns {{ light: Record<string, string>, dark: Record<string, string> }}
 */
function parseThemeBlocks(cssText) {
  const clean = stripCssComments(cssText);
  const rootMatch = /:root\s*\{([\s\S]*?)\}/.exec(clean);
  const darkMatch = /html\[data-ds-dark-theme\],\s*body\[data-ds-dark-theme\]\s*\{([\s\S]*?)\}/.exec(clean);
  assert.ok(rootMatch, 'expected :root block in stylesheet');
  assert.ok(darkMatch, 'expected html[data-ds-dark-theme], body[data-ds-dark-theme] block in stylesheet');

  const parseDecls = (body) => {
    const out = {};
    for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      out[m[1]] = m[2].replace(/\s+/g, ' ').trim();
    }
    return out;
  };

  return {
    light: parseDecls(rootMatch[1]),
    dark: parseDecls(darkMatch[1]),
  };
}

/**
 * Resolve a custom property for `theme` (`'light'` or `'dark'`) with CSS cascade fallback.
 * @param {{ light: Record<string, string>, dark: Record<string, string> }} blocks
 * @param {'light' | 'dark'} theme
 * @param {string} name
 * @returns {string}
 */
function resolveToken(blocks, theme, name) {
  const raw = theme === 'dark' && name in blocks.dark ? blocks.dark[name] : blocks.light[name];
  if (raw === undefined) {
    throw new Error(`Missing token ${name} in ${theme} theme`);
  }
  const varRef = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(raw);
  if (varRef) {
    return resolveToken(blocks, theme, varRef[1]);
  }
  return raw;
}

/**
 * Extract a CSS declaration value from a specific rule block in `cssText`.
 * @param {string} cssText
 * @param {RegExp} selectorRe
 * @param {string} propName
 * @returns {string}
 */
function extractRuleProperty(cssText, selectorRe, propName) {
  const clean = stripCssComments(cssText);
  const blockRe = new RegExp(`${selectorRe.source}\\s*\\{([^}]*)\\}`, 'm');
  const block = blockRe.exec(clean);
  assert.ok(block, `expected CSS rule matching ${selectorRe}`);
  const propRe = new RegExp(`(?:^|;)\\s*${propName}\\s*:\\s*([^;]+);`, 'i');
  const prop = propRe.exec(block[1]);
  assert.ok(prop, `expected property "${propName}" in rule ${selectorRe}`);
  return prop[1].replace(/\s+/g, ' ').trim();
}

/**
 * Parse RGB stops from `--boot-scene` linear-gradient(...).
 * @param {string} gradientValue
 * @returns {Array<{ color: [number, number, number, number], stop: number }>}
 */
function parseGradientStops(gradientValue) {
  const stops = [];
  for (const m of gradientValue.matchAll(/(rgba?\([^)]+\))\s+(\d+(?:\.\d+)?)%/gi)) {
    stops.push({ color: parseCssColor(m[1]), stop: Number(m[2]) });
  }
  return stops;
}

/**
 * Audit all semantic desktop, mobile, and boot ticker contrast pairs.
 * @param {{ desktopCss: string, mobileCss: string, bootTokensCss: string, bootCss: string }} sources
 * @returns {Array<{ token: string, surface: string, theme: string, ratio: number, minimum: number, pass: boolean }>}
 */
function auditTokenContrast({ desktopCss, mobileCss, bootTokensCss, bootCss }) {
  const desktop = parseThemeBlocks(desktopCss);
  const mobile = parseThemeBlocks(mobileCss);
  const boot = parseThemeBlocks(bootTokensCss);
  const results = [];

  const check = (theme, token, surface, fg, bg, minimum = WCAG_AA_NORMAL_TEXT) => {
    const ratio = contrastRatio(fg, bg);
    results.push({ token, surface, theme, ratio, minimum, pass: ratio >= minimum });
  };

  // --- Shared desktop & mobile light-theme semantic pairs ---
  for (const [label, sheet] of [
    ['desktop', desktop],
    ['mobile', mobile],
  ]) {
    const bgBase = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-bg-base'));
    const bgModule = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-bg-module-platform'));
    const labelTertiary = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-label-tertiary'));
    const labelCaption = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-label-caption'));
    const success = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-state-success-primary'));
    const warn = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-state-warn-primary'));
    const warnBg = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-state-warn-tertiary'));
    const business = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-state-business-primary'));
    const fgOnPrimary = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-label-primary-foreground'));

    check('light', '--dsw-alias-label-tertiary', `${label} --dsw-alias-bg-base`, labelTertiary, bgBase);
    check('light', '--dsw-alias-label-tertiary', `${label} --dsw-alias-bg-module-platform`, labelTertiary, bgModule);
    check('light', '--dsw-alias-label-caption', `${label} --dsw-alias-bg-base`, labelCaption, bgBase);
    check('light', '--dsw-alias-label-caption', `${label} --dsw-alias-bg-module-platform`, labelCaption, bgModule);
    check('light', '--dsw-alias-state-success-primary', `${label} --dsw-alias-bg-base`, success, bgBase);
    check('light', '--dsw-alias-state-success-primary', `${label} .diff-line.add (12% tint over #fff)`, success, compositeOver(success, bgBase, 0.12));
    check('light', '--dsw-alias-state-warn-primary', `${label} --dsw-alias-bg-base`, warn, bgBase);
    check('light', '--dsw-alias-state-warn-primary', `${label} --dsw-alias-state-warn-tertiary`, warn, warnBg);
    check('light', '--dsw-alias-state-business-primary', `${label} --dsw-alias-bg-base`, business, bgBase);
    check('light', '--dsw-alias-label-primary-foreground', `${label} --dsw-alias-state-business-primary`, fgOnPrimary, business);

    if (label === 'desktop') {
      const warnLabel = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-state-warn-label'));
      const rawBusinessBg = parseCssColor(resolveToken(sheet, 'light', '--dsw-alias-state-business-tertiary'));
      const businessBg = rawBusinessBg[3] < 1 ? compositeOver(rawBusinessBg, bgBase) : rawBusinessBg;
      check('light', '--dsw-alias-state-warn-label', 'desktop --dsw-alias-state-warn-tertiary', warnLabel, warnBg);
      check('light', '--dsw-alias-state-business-primary', 'desktop --dsw-alias-state-business-tertiary', business, businessBg);
    }

    if (label === 'mobile') {
      const mobileCardBg = parseCssColor('#eff4f6');
      check('light', '--dsw-alias-state-success-primary', 'mobile connect card (#eff4f6)', success, mobileCardBg);
      check('light', '--dsw-alias-state-success-primary', 'mobile .cloud-badge (14% tint over #eff4f6)', success, compositeOver(success, mobileCardBg, 0.14));
    }

    // --- Shared desktop & mobile dark-theme semantic pairs ---
    const darkBgBase = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-bg-base'));
    const darkLayer1 = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-bg-layer-1'));
    const darkLayer2 = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-bg-layer-2'));
    const darkModule = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-bg-module-platform'));
    const darkCaption = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-label-caption'));
    const darkTertiary = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-label-tertiary'));
    const darkSuccess = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-state-success-primary'));
    const darkWarn = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-state-warn-primary'));
    const darkWarnBg = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-state-warn-tertiary'));

    check('dark', '--dsw-alias-label-caption', `${label} --dsw-alias-bg-layer-1`, darkCaption, darkLayer1);
    check('dark', '--dsw-alias-label-caption', `${label} --dsw-alias-bg-layer-2`, darkCaption, darkLayer2);
    check('dark', '--dsw-alias-label-caption', `${label} --dsw-alias-bg-module-platform`, darkCaption, darkModule);
    check('dark', '--dsw-alias-label-tertiary', `${label} --dsw-alias-bg-module-platform`, darkTertiary, darkModule);
    check('dark', '--dsw-alias-state-success-primary', `${label} --dsw-alias-bg-base`, darkSuccess, darkBgBase);
    check('dark', '--dsw-alias-state-success-primary', `${label} --dsw-alias-bg-module-platform`, darkSuccess, darkModule);
    check('dark', '--dsw-alias-state-warn-primary', `${label} --dsw-alias-state-warn-tertiary`, darkWarn, darkWarnBg);

    if (label === 'desktop') {
      const darkLayer3 = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-bg-layer-3'));
      const darkWarnLabel = parseCssColor(resolveToken(sheet, 'dark', '--dsw-alias-state-warn-label'));
      check('dark', '--dsw-alias-label-caption', 'desktop --dsw-alias-bg-layer-3', darkCaption, darkLayer3);
      check('dark', '--dsw-alias-state-warn-label', 'desktop --dsw-alias-state-warn-tertiary', darkWarnLabel, darkWarnBg);
    }
  }

  // --- Boot screen ticker (light & dark) ---
  const tickerBgProp = extractRuleProperty(bootCss, /\.ticker-inner/, 'background');
  assert.equal(tickerBgProp, 'var(--boot-ticker-bg)', '.ticker-inner must use var(--boot-ticker-bg)');
  const tickerCountOpacity = Number(extractRuleProperty(bootCss, /\.ticker-count/, 'opacity'));
  const tickerOpenOpacity = Number(extractRuleProperty(bootCss, /\.ticker-open/, 'opacity'));

  for (const theme of ['light', 'dark']) {
    const stops = parseGradientStops(resolveToken(boot, theme, '--boot-scene'));
    assert.ok(stops.length >= 2, `expected gradient stops in ${theme} --boot-scene`);
    // Check both the bottom-most stop (100%) and the upper underwater stop behind the ticker (~85%/78%).
    const bottomStops = stops.slice(-2);
    const pillBg = parseCssColor(resolveToken(boot, theme, '--boot-ticker-bg'));
    const under = parseCssColor(resolveToken(boot, theme, '--boot-under'));
    const underAlert = parseCssColor(resolveToken(boot, theme, '--boot-under-alert'));

    for (const { color: sceneColor, stop } of bottomStops) {
      const compositedPill = compositeOver(pillBg, sceneColor);
      const surfaceLabel = `boot .ticker-inner (--boot-ticker-bg over ${stop}% scene stop)`;
      check(theme, '--boot-under', surfaceLabel, under, compositedPill);
      check(theme, '--boot-under-alert', surfaceLabel, underAlert, compositedPill);
      check(
        theme,
        '.ticker-count (--boot-under)',
        `${surfaceLabel} @ opacity ${tickerCountOpacity}`,
        compositeOver(under, compositedPill, tickerCountOpacity),
        compositedPill,
      );
      check(
        theme,
        '.ticker-open (--boot-under)',
        `${surfaceLabel} @ opacity ${tickerOpenOpacity}`,
        compositeOver(under, compositedPill, tickerOpenOpacity),
        compositedPill,
      );
    }
  }

  return results;
}

function formatContrastFailures(results) {
  return results
    .filter((r) => !r.pass)
    .map((r) => `[${r.theme}] ${r.token} on ${r.surface}: ${r.ratio.toFixed(2)}:1 (min ${r.minimum.toFixed(2)}:1)`);
}

const desktopCss = fs.readFileSync(path.join(ROOT, 'src/shared/dsh-webui-tokens.css'), 'utf8');
const mobileCss = fs.readFileSync(path.join(ROOT, 'mobile/web/tokens.css'), 'utf8');
const bootTokensCss = fs.readFileSync(path.join(ROOT, 'src/renderer/boot-tokens.css'), 'utf8');
const bootCss = fs.readFileSync(path.join(ROOT, 'src/renderer/boot.css'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/design-tokens.json'), 'utf8'));

test('shared --dsw-* tokens have zero drift between desktop and mobile stylesheets', () => {
  const desktop = parseThemeBlocks(desktopCss);
  const mobile = parseThemeBlocks(mobileCss);

  for (const theme of ['light', 'dark']) {
    for (const [token, expected] of Object.entries(manifest.shared[theme])) {
      assert.equal(desktop[theme][token], expected, `desktop ${theme} ${token} matches canonical manifest`);
      assert.equal(mobile[theme][token], expected, `mobile ${theme} ${token} matches canonical manifest`);
    }

    const drift = [];
    for (const propName of Object.keys(desktop[theme])) {
      if (!propName.startsWith('--dsw-')) continue;
      if (!(propName in mobile[theme])) continue;
      if (ALLOWED_MOBILE_TOKEN_OVERRIDES.has(propName)) continue;
      const desktopVal = desktop[theme][propName];
      const mobileVal = mobile[theme][propName];
      if (desktopVal !== mobileVal) {
        drift.push(`${theme} ${propName}: desktop="${desktopVal}" vs mobile="${mobileVal}"`);
      }
    }
    assert.deepEqual(drift, []);
  }

  // Preserve mobile rgba fallback block for WebViews without color-mix().
  assert.match(mobileCss, /--dsw-specific-input-major:\s*rgba\(255,\s*255,\s*255,\s*0\.8\)/);
  assert.match(mobileCss, /--dsw-specific-menu:\s*rgba\(255,\s*255,\s*255,\s*0\.8\)/);
  assert.match(mobileCss, /--dsw-specific-dialog:\s*rgba\(255,\s*255,\s*255,\s*0\.8\)/);
  assert.match(mobileCss, /@supports \(color: color-mix\(in srgb, currentColor, transparent\)\)/);
});

test('all audited desktop, mobile, and boot ticker pairs meet WCAG 2.1 AA (>= 4.50:1)', () => {
  const results = auditTokenContrast({ desktopCss, mobileCss, bootTokensCss, bootCss });
  assert.ok(results.length >= 30, `expected comprehensive contrast audit, got ${results.length} pairs`);
  const failures = formatContrastFailures(results);
  assert.deepEqual(failures, [], `WCAG 2.1 AA contrast failures:\n${failures.join('\n')}`);
});

test('label luminance hierarchy stays monotonic in both light and dark themes', () => {
  const desktop = parseThemeBlocks(desktopCss);
  const tiers = [
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-label-caption',
    '--dsw-alias-label-dimmed',
  ];

  const lightLum = tiers.map((t) => relativeLuminance(parseCssColor(resolveToken(desktop, 'light', t))));
  for (let i = 1; i < lightLum.length; i += 1) {
    assert.ok(
      lightLum[i] > lightLum[i - 1],
      `light theme hierarchy broken: ${tiers[i]} (${lightLum[i].toFixed(4)}) should be lighter than ${tiers[i - 1]} (${lightLum[i - 1].toFixed(4)})`,
    );
  }

  const darkLum = tiers.map((t) => relativeLuminance(parseCssColor(resolveToken(desktop, 'dark', t))));
  for (let i = 1; i < darkLum.length; i += 1) {
    assert.ok(
      darkLum[i] < darkLum[i - 1],
      `dark theme hierarchy broken: ${tiers[i]} (${darkLum[i].toFixed(4)}) should be dimmer than ${tiers[i - 1]} (${darkLum[i - 1].toFixed(4)})`,
    );
  }
});

test('planted failing token values below 4.50:1 are rejected with token, surface, and ratio (negative control)', () => {
  const brokenDesktopCss = desktopCss.replace(
    /--dsw-alias-label-caption:\s*rgb\(107,\s*112,\s*119\);/,
    '--dsw-alias-label-caption: rgb(173, 178, 184);',
  );
  const tokenFailures = formatContrastFailures(
    auditTokenContrast({ desktopCss: brokenDesktopCss, mobileCss, bootTokensCss, bootCss }),
  );
  assert.ok(
    tokenFailures.some(
      (msg) =>
        msg.includes('--dsw-alias-label-caption') &&
        msg.includes('--dsw-alias-bg-base') &&
        msg.includes('2.13:1'),
    ),
    `expected planted light caption failure with token/surface/ratio, got: ${tokenFailures.join('; ')}`,
  );

  const brokenBootTokensCss = bootTokensCss.replace(
    /--boot-ticker-bg:\s*rgba\(16,\s*42,\s*58,\s*0\.72\);/,
    '--boot-ticker-bg: rgba(16, 42, 58, 0);',
  );
  const bootFailures = formatContrastFailures(
    auditTokenContrast({ desktopCss, mobileCss, bootTokensCss: brokenBootTokensCss, bootCss }),
  );
  assert.ok(
    bootFailures.some(
      (msg) =>
        msg.includes('--boot-under') &&
        msg.includes('boot .ticker-inner') &&
        /\d+\.\d{2}:1/.test(msg),
    ),
    `expected planted boot ticker failure with token/surface/ratio, got: ${bootFailures.join('; ')}`,
  );
});
