#!/usr/bin/env node
/**
 * Deterministically generates Wisle's DSH token mirrors from upstream
 * `vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css`
 * and the versioned override & palette manifest `scripts/token-mirrors.config.json`:
 *
 *   - src/shared/dsh-webui-tokens.css
 *   - mobile/web/tokens.css
 *   - src/whale-ui/genui/client/artifact/standalone-theme.ts
 *   - mobile/android/app/src/main/java/ai/deepseek/harness/mobile/ui/theme/DshGeneratedTokens.kt
 *
 * Pure Node.js (zero third-party dependencies) so `scripts/check-generated.mjs`
 * can verify all four outputs byte-for-byte in an isolated temp directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * @typedef {string | { r: number, g: number, b: number, a: string | number } | { hex: string, alpha: number }} PaletteColor
 * @typedef {{ light: Record<string, PaletteColor>, dark: Record<string, PaletteColor> }} PaletteDefinition
 * @typedef {{ value: string, reason: string }} TokenOverride
 * @typedef {{
 *   output: string,
 *   format: 'css' | 'ts' | 'kotlin',
 *   headerLines?: string[],
 *   exportName?: string,
 *   docComment?: string,
 *   packageName?: string,
 *   objectName?: string,
 *   palette?: string,
 *   optInPalettes?: Record<string, string>,
 *   optInThemes?: Array<{
 *     id: string,
 *     palette: string,
 *     lightSelector: string,
 *     darkSelector: string,
 *     overrides?: { light?: Record<string, string>, dark?: Record<string, string> },
 *   }>,
 *   lightSelector?: string,
 *   darkSelector?: string,
 *   lightPreamble?: string[],
 *   darkPreamble?: string[],
 *   staticTokens?: string[],
 *   lightTokens?: string[],
 *   darkTokens?: string[],
 *   overrides?: { light?: Record<string, TokenOverride>, dark?: Record<string, TokenOverride> },
 *   extraTokens?: { light?: Record<string, string>, dark?: Record<string, string> },
 *   betweenBlocksCss?: string[],
 *   afterBlocksCss?: string[],
 * }} TargetConfig
 * @typedef {{
 *   version: number,
 *   source: string,
 *   rebuildCommand: string,
 *   palettes?: Record<string, PaletteDefinition>,
 *   targets: Record<string, TargetConfig>,
 * }} MirrorConfig
 * @typedef {{ root: Map<string, string>, light: Map<string, string>, dark: Map<string, string> }} ParsedDesignPlatform
 */

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_REL = path.join('scripts', 'token-mirrors.config.json');

/** @param {string} css */
function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Parse top-level CSS rule blocks `{ selector, body }`.
 * Handles nested blocks (e.g. `@supports`, `@media`) by tracking brace depth.
 * @param {string} css
 * @returns {Array<{ selector: string, body: string }>}
 */
function parseTopLevelBlocks(css) {
  const clean = stripCssComments(css);
  /** @type {Array<{ selector: string, body: string }>} */
  const blocks = [];
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf('{', i);
    if (open === -1) break;
    const selector = clean.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth += 1;
      else if (clean[j] === '}') depth -= 1;
      j += 1;
    }
    blocks.push({ selector, body: clean.slice(open + 1, j - 1) });
    i = j;
  }
  return blocks;
}

/**
 * Parse CSS custom property declarations (`--name: value;`) from a rule body.
 * @param {string} body
 * @returns {Map<string, string>}
 */
function parseCustomProperties(body) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const name = part.slice(0, colon).trim();
    if (!name.startsWith('--')) continue;
    const value = part.slice(colon + 1).trim().replace(/\s+/g, ' ');
    map.set(name, value);
  }
  return map;
}

/**
 * Parse `:root`, light `body`, and dark `body[data-ds-dark-theme]` custom
 * properties from upstream `design-platform.css`.
 * @param {string} cssText
 * @returns {ParsedDesignPlatform}
 */
export function parseDesignPlatformCss(cssText) {
  /** @type {Map<string, string>} */
  const root = new Map();
  /** @type {Map<string, string>} */
  const light = new Map();
  /** @type {Map<string, string>} */
  const dark = new Map();
  for (const block of parseTopLevelBlocks(cssText)) {
    const sel = block.selector.replace(/\s+/g, ' ');
    if (sel === ':root') {
      for (const [k, v] of parseCustomProperties(block.body)) root.set(k, v);
    } else if (sel === 'body') {
      for (const [k, v] of parseCustomProperties(block.body)) light.set(k, v);
    } else if (sel === 'body[data-ds-dark-theme]') {
      for (const [k, v] of parseCustomProperties(block.body)) dark.set(k, v);
    }
  }
  return { root, light, dark };
}

/**
 * Convert `#rrggbb` hex literals to `rgb(r, g, b)` and normalize decimal zeros.
 * @param {string} raw
 * @returns {string}
 */
function normalizeCssValue(raw) {
  const withRgb = raw.replace(/#([0-9a-fA-F]{6})\b/g, (/** @type {string} */ _, /** @type {string} */ hex) => {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return `rgb(${r}, ${g}, ${b})`;
  });
  return withRgb.replace(/\b0\.(\d*?)0+\b/g, (/** @type {string} */ _, /** @type {string} */ digits) => (
    digits ? `0.${digits}` : '0'
  ));
}

/**
 * Resolve `var(--token)` references across an ordered list of scopes.
 * Preserves unresolved `var(...)` fallbacks or unknown references intact.
 * @param {string} value
 * @param {Array<Map<string, string>>} scopes
 * @returns {string}
 */
function resolveVarReferences(value, scopes) {
  let current = value;
  for (let pass = 0; pass < 12; pass += 1) {
    let changed = false;
    const next = current.replace(
      /var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^()]+))?\)/gi,
      (/** @type {string} */ match, /** @type {string} */ name, /** @type {string | undefined} */ fallback) => {
        for (const scope of scopes) {
          const found = scope.get(name);
          if (found !== undefined) {
            changed = true;
            return found;
          }
        }
        if (fallback !== undefined) {
          changed = true;
          return fallback.trim();
        }
        return match;
      },
    );
    current = next;
    if (!changed) break;
  }
  return normalizeCssValue(current);
}

/**
 * Resolve a single upstream token in `'static' | 'light' | 'dark'` scope.
 * @param {string} tokenName
 * @param {'static' | 'light' | 'dark'} scopeName
 * @param {ParsedDesignPlatform} parsed
 * @returns {string}
 */
function resolveUpstreamToken(tokenName, scopeName, parsed) {
  if (scopeName === 'static') {
    const raw = parsed.root.get(tokenName);
    if (raw === undefined) {
      throw new Error(`Upstream design-platform.css :root is missing static token "${tokenName}"`);
    }
    return resolveVarReferences(raw, [parsed.root]);
  }
  if (scopeName === 'light') {
    const raw = parsed.light.get(tokenName) ?? parsed.root.get(tokenName);
    if (raw === undefined) {
      throw new Error(`Upstream design-platform.css light scope is missing token "${tokenName}"`);
    }
    return resolveVarReferences(raw, [parsed.light, parsed.root]);
  }
  const raw = parsed.dark.get(tokenName) ?? parsed.light.get(tokenName) ?? parsed.root.get(tokenName);
  if (raw === undefined) {
    throw new Error(`Upstream design-platform.css dark scope is missing token "${tokenName}"`);
  }
  return resolveVarReferences(raw, [parsed.dark, parsed.light, parsed.root]);
}

/**
 * @param {string} name
 * @param {string} value
 */
function formatDeclaration(name, value) {
  return `  ${name}: ${value};`;
}

/**
 * @param {string} selector
 * @param {string[]} lines
 */
function renderRuleBlock(selector, lines) {
  return `${selector} {\n${lines.join('\n')}\n}`;
}

/**
 * Convert a hex string `#RRGGBB` to `[r, g, b]`.
 * @param {string} hex
 * @returns {[number, number, number]}
 */
function parseHexRgb(hex) {
  const m = hex.trim().match(/^#([0-9a-fA-F]{6})$/);
  if (!m) throw new Error(`Invalid #RRGGBB hex color "${hex}"`);
  const body = m[1];
  return [
    Number.parseInt(body.slice(0, 2), 16),
    Number.parseInt(body.slice(2, 4), 16),
    Number.parseInt(body.slice(4, 6), 16),
  ];
}

/**
 * Format a numeric alpha channel (0..1) cleanly without trailing zeros.
 * @param {number} alpha
 * @returns {string}
 */
function formatAlpha(alpha) {
  return String(Number(alpha.toFixed(3)));
}

/**
 * Parse a palette byte alpha (`0x14` or `20`) to integer 0..255.
 * @param {string | number} raw
 * @returns {number}
 */
function parseByteAlpha(raw) {
  const value = typeof raw === 'number'
    ? raw
    : Number.parseInt(raw.trim(), raw.trim().toLowerCase().startsWith('0x') ? 16 : 10);
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new Error(`Invalid byte alpha "${raw}"`);
  }
  return value;
}

/**
 * Render a structured SSOT palette color to a CSS color value.
 * @param {PaletteColor} color
 * @returns {string}
 */
export function formatPaletteColorCss(color) {
  if (typeof color === 'string') {
    const trimmed = color.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      const [r, g, b] = parseHexRgb(trimmed);
      return `rgb(${r}, ${g}, ${b})`;
    }
    if (/^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/i.test(trimmed)) {
      return trimmed.replace(/\s+/g, ' ').replace(/,\s*/g, ', ');
    }
    if (/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*[\d.]+\s*\)$/i.test(trimmed)) {
      return trimmed.replace(/\s+/g, ' ').replace(/,\s*/g, ', ');
    }
    throw new Error(`Unsupported palette color string "${color}"`);
  }
  if ('hex' in color) {
    const [r, g, b] = parseHexRgb(color.hex);
    return `rgba(${r}, ${g}, ${b}, ${formatAlpha(color.alpha)})`;
  }
  const aByte = parseByteAlpha(color.a);
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${formatAlpha(aByte / 255)})`;
}

/**
 * Render a structured SSOT palette color to a Jetpack Compose `Color(...)` expression.
 * @param {PaletteColor} color
 * @returns {string}
 */
export function formatPaletteColorKotlin(color) {
  if (typeof color === 'string') {
    const trimmed = color.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      return `Color(0xFF${trimmed.slice(1).toUpperCase()})`;
    }
    const rgbMatch = trimmed.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i);
    if (rgbMatch) {
      return `Color(${Number(rgbMatch[1])}, ${Number(rgbMatch[2])}, ${Number(rgbMatch[3])})`;
    }
    throw new Error(`Unsupported Kotlin palette color string "${color}"`);
  }
  if ('hex' in color) {
    const hex = color.hex.trim().slice(1).toUpperCase();
    return `Color(0xFF${hex}).copy(alpha = ${color.alpha}f)`;
  }
  const aByte = parseByteAlpha(color.a);
  const aHex = aByte.toString(16).toUpperCase().padStart(2, '0');
  return `Color(${color.r}, ${color.g}, ${color.b}, 0x${aHex})`;
}

/**
 * Resolve `$palette:<paletteName>.<tokenName>` references against `config.palettes`.
 * @param {string} value
 * @param {'light' | 'dark'} scopeName
 * @param {MirrorConfig} config
 * @returns {string}
 */
function resolvePaletteRef(value, scopeName, config) {
  if (!value.startsWith('$palette:')) return value;
  const ref = value.slice('$palette:'.length).trim();
  const dot = ref.indexOf('.');
  if (dot === -1) {
    throw new Error(`Invalid palette reference "${value}" (expected "$palette:<name>.<token>")`);
  }
  const paletteName = ref.slice(0, dot);
  const tokenName = ref.slice(dot + 1);
  const palette = config.palettes?.[paletteName];
  if (!palette) {
    throw new Error(`Unknown palette "${paletteName}" referenced by "${value}"`);
  }
  const color = palette[scopeName]?.[tokenName];
  if (color === undefined) {
    throw new Error(`Palette "${paletteName}.${scopeName}" is missing token "${tokenName}"`);
  }
  return formatPaletteColorCss(color);
}

/**
 * @param {TargetConfig} target
 * @param {ParsedDesignPlatform} parsed
 * @param {MirrorConfig} config
 * @returns {string[]}
 */
function collectLightLines(target, parsed, config) {
  /** @type {string[]} */
  const lines = [];
  for (const line of target.lightPreamble ?? []) {
    lines.push(`  ${line}`);
  }
  const lightOverrides = target.overrides?.light ?? {};
  for (const token of target.staticTokens ?? []) {
    const raw = lightOverrides[token]?.value;
    const value = raw !== undefined ? resolvePaletteRef(raw, 'light', config) : resolveUpstreamToken(token, 'static', parsed);
    lines.push(formatDeclaration(token, value));
  }
  for (const token of target.lightTokens ?? []) {
    const raw = lightOverrides[token]?.value;
    const value = raw !== undefined ? resolvePaletteRef(raw, 'light', config) : resolveUpstreamToken(token, 'light', parsed);
    lines.push(formatDeclaration(token, value));
  }
  for (const [token, value] of Object.entries(target.extraTokens?.light ?? {})) {
    lines.push(formatDeclaration(token, resolvePaletteRef(value, 'light', config)));
  }
  return lines;
}

/**
 * @param {TargetConfig} target
 * @param {ParsedDesignPlatform} parsed
 * @param {MirrorConfig} config
 * @returns {string[]}
 */
function collectDarkLines(target, parsed, config) {
  /** @type {string[]} */
  const lines = [];
  for (const line of target.darkPreamble ?? []) {
    lines.push(`  ${line}`);
  }
  const darkOverrides = target.overrides?.dark ?? {};
  for (const token of target.darkTokens ?? []) {
    const raw = darkOverrides[token]?.value;
    const value = raw !== undefined ? resolvePaletteRef(raw, 'dark', config) : resolveUpstreamToken(token, 'dark', parsed);
    lines.push(formatDeclaration(token, value));
  }
  for (const [token, value] of Object.entries(target.extraTokens?.dark ?? {})) {
    lines.push(formatDeclaration(token, resolvePaletteRef(value, 'dark', config)));
  }
  return lines;
}

/**
 * Render a deterministic Jetpack Compose Kotlin token object from a shared SSOT palette.
 * @param {TargetConfig} target
 * @param {MirrorConfig} config
 * @returns {string}
 */
function renderKotlinTarget(target, config) {
  if (!target.palette) {
    throw new Error(`Kotlin target "${target.output}" requires a "palette" name`);
  }
  const palette = config.palettes?.[target.palette];
  if (!palette) {
    throw new Error(`Kotlin target "${target.output}" references unknown palette "${target.palette}"`);
  }
  const pkg = target.packageName;
  const objName = target.objectName;
  if (!pkg || !objName) {
    throw new Error(`Kotlin target "${target.output}" requires "packageName" and "objectName"`);
  }
  /** @param {string} scope @param {Record<string, PaletteColor>} entries */
  const renderScope = (scope, entries) => {
    const props = Object.entries(entries).map(
      ([name, color]) => `        val ${name}: Color = ${formatPaletteColorKotlin(color)}`,
    );
    return `    object ${scope} {\n${props.join('\n')}\n    }`;
  };
  const headerLines = [
    ...(target.headerLines ?? []),
    `AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.`,
    `Source: scripts/token-mirrors.config.json (palettes.${target.palette}).`,
    `Regenerate with: ${config.rebuildCommand}`,
  ].map((line) => `// ${line}`);
  const blocks = [
    renderScope('Light', palette.light),
    '',
    renderScope('Dark', palette.dark),
  ];
  for (const [prefix, optInPaletteName] of Object.entries(target.optInPalettes ?? {})) {
    const optInPalette = config.palettes?.[optInPaletteName];
    if (!optInPalette) {
      throw new Error(`Kotlin target "${target.output}" references unknown opt-in palette "${optInPaletteName}"`);
    }
    blocks.push('', renderScope(`${prefix}Light`, optInPalette.light), '', renderScope(`${prefix}Dark`, optInPalette.dark));
  }
  return [
    ...headerLines,
    `package ${pkg}`,
    ``,
    `import androidx.compose.ui.graphics.Color`,
    ``,
    `object ${objName} {`,
    ...blocks,
    `}`,
    ``,
  ].join('\n');
}

/**
 * Render an opt-in scoped CSS theme block (strictly `[data-dsh-theme='<id>']`).
 * @param {NonNullable<TargetConfig['optInThemes']>[number]} theme
 * @param {MirrorConfig} config
 * @returns {string[]}
 */
function renderOptInCssTheme(theme, config) {
  const palette = config.palettes?.[theme.palette];
  if (!palette) {
    throw new Error(`Opt-in theme "${theme.id}" references unknown palette "${theme.palette}"`);
  }
  /** @param {'light' | 'dark'} scopeName */
  const collectThemeLines = (scopeName) => {
    /** @type {string[]} */
    const lines = [];
    for (const [token, rawVal] of Object.entries(theme.overrides?.[scopeName] ?? {})) {
      lines.push(formatDeclaration(token, resolvePaletteRef(rawVal, scopeName, config)));
    }
    return lines;
  };
  const blocks = [];
  const lightLines = collectThemeLines('light');
  if (lightLines.length) blocks.push(renderRuleBlock(theme.lightSelector, lightLines));
  const darkLines = collectThemeLines('dark');
  if (darkLines.length) blocks.push(renderRuleBlock(theme.darkSelector, darkLines));
  return blocks;
}

/**
 * Render one mirror target (`css`, `ts`, or `kotlin`) deterministically.
 * @param {TargetConfig} target
 * @param {ParsedDesignPlatform} parsed
 * @param {MirrorConfig} config
 * @returns {string}
 */
function renderTarget(target, parsed, config) {
  if (target.format === 'kotlin') {
    return renderKotlinTarget(target, config);
  }
  const lightBlock = renderRuleBlock(target.lightSelector ?? ':root', collectLightLines(target, parsed, config));
  const darkBlock = renderRuleBlock(target.darkSelector ?? 'body[data-ds-dark-theme]', collectDarkLines(target, parsed, config));
  const sections = [lightBlock];
  if (target.betweenBlocksCss?.length) {
    sections.push(target.betweenBlocksCss.join('\n'));
  }
  sections.push(darkBlock);
  for (const theme of target.optInThemes ?? []) {
    sections.push(...renderOptInCssTheme(theme, config));
  }
  if (target.afterBlocksCss?.length) {
    sections.push(target.afterBlocksCss.join('\n'));
  }
  const bodyCss = sections.join('\n\n');

  if (target.format === 'ts') {
    const header = [
      `// AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.`,
      `// Source: ${config.source}`,
      `// Overrides: scripts/token-mirrors.config.json`,
      `// Regenerate with: ${config.rebuildCommand}`,
    ].join('\n');
    return `${header}\n${target.docComment}\nexport const ${target.exportName} = \`\n${bodyCss}\n\`\n`;
  }

  const commentLines = [
    ...(target.headerLines ?? []),
    `AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.`,
    `Source: ${config.source} + scripts/token-mirrors.config.json.`,
    `Regenerate with: ${config.rebuildCommand}`,
  ];
  const header = `/* ${commentLines.join('\n   ')} */`;
  return `${header}\n\n${bodyCss}\n`;
}

/**
 * @param {string} [rootDir]
 * @returns {MirrorConfig}
 */
export function loadConfig(rootDir = defaultRootDir) {
  const configPath = path.join(rootDir, CONFIG_REL);
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

/**
 * Generate all configured token mirrors under `rootDir`.
 * @param {string} [rootDir]
 * @param {{ write?: boolean }} [options]
 * @returns {{ outputs: Array<{ output: string, content: string }> }}
 */
export function generateTokenMirrors(rootDir = defaultRootDir, { write = true } = {}) {
  const config = loadConfig(rootDir);
  const sourcePath = path.join(rootDir, config.source);
  const parsed = parseDesignPlatformCss(fs.readFileSync(sourcePath, 'utf8'));
  /** @type {Array<{ output: string, content: string }>} */
  const outputs = [];

  for (const target of Object.values(config.targets)) {
    const content = renderTarget(target, parsed, config);
    outputs.push({ output: target.output, content });
    if (write) {
      const absOut = path.join(rootDir, target.output);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, content, 'utf8');
    }
  }
  return { outputs };
}

/**
 * @param {TargetConfig} target
 * @param {string} fileText
 * @returns {string}
 */
function extractMirrorCss(target, fileText) {
  if (target.format !== 'ts') return fileText;
  const match = fileText.match(/export const [A-Z0-9_]+\s*=\s*`([\s\S]*?)`/);
  if (!match) {
    throw new Error(`Could not extract template CSS from ${target.output}`);
  }
  return match[1];
}

/**
 * @param {string} cssText
 * @returns {{ light: Map<string, string>, dark: Map<string, string> }}
 */
function parseMirrorScopes(cssText) {
  /** @type {Map<string, string>} */
  const light = new Map();
  /** @type {Map<string, string>} */
  const dark = new Map();
  for (const block of parseTopLevelBlocks(cssText)) {
    const sel = block.selector.replace(/\s+/g, ' ');
    if (sel.includes('data-dsh-theme')) continue;
    if (sel === ':root') {
      for (const [k, v] of parseCustomProperties(block.body)) light.set(k, v);
    } else if (sel.includes('data-ds-dark-theme')) {
      for (const [k, v] of parseCustomProperties(block.body)) dark.set(k, v);
    }
  }
  return { light, dark };
}

/**
 * @param {string} targetName
 * @param {'light' | 'dark'} scopeName
 * @param {Map<string, string>} tokens
 * @param {Array<Map<string, string>>} scopes
 * @param {Record<string, TokenOverride>} allowlist
 * @param {ParsedDesignPlatform} parsed
 * @param {string[]} mismatches
 */
function auditScopeTokens(targetName, scopeName, tokens, scopes, allowlist, parsed, mismatches) {
  /** @param {string} token */
  const hasUpstream = (token) => (
    scopeName === 'light'
      ? parsed.light.has(token) || parsed.root.has(token)
      : parsed.dark.has(token) || parsed.light.has(token) || parsed.root.has(token)
  );

  for (const [token, val] of tokens) {
    if (!hasUpstream(token)) continue;
    if (Object.prototype.hasOwnProperty.call(allowlist, token)) continue;
    const expected = resolveUpstreamToken(token, scopeName, parsed);
    const actual = resolveVarReferences(val, scopes);
    if (actual !== expected) {
      mismatches.push(`${targetName} ${scopeName} ${token}: got "${actual}", expected "${expected}"`);
    }
  }
}

/**
 * @param {string} targetName
 * @param {Map<string, string>} light
 * @param {Map<string, string>} dark
 * @param {Record<string, TokenOverride>} darkAllow
 * @param {ParsedDesignPlatform} parsed
 * @param {string[]} mismatches
 */
function auditMissingDarkTokens(targetName, light, dark, darkAllow, parsed, mismatches) {
  for (const token of light.keys()) {
    if (dark.has(token) || !parsed.dark.has(token)) continue;
    if (Object.prototype.hasOwnProperty.call(darkAllow, token)) continue;
    const upstreamLight = resolveUpstreamToken(token, 'light', parsed);
    const upstreamDark = resolveUpstreamToken(token, 'dark', parsed);
    if (upstreamLight !== upstreamDark) {
      mismatches.push(
        `${targetName} dark ${token}: missing dark override (inherits "${upstreamLight}", expected "${upstreamDark}")`,
      );
    }
  }
}

/**
 * Audit semantic parity between upstream `design-platform.css` and all three
 * mirrors, allowing only divergences explicitly recorded in `overrides`.
 * Returns an array of mismatch description strings (empty when clean).
 * @param {string} [rootDir]
 * @returns {string[]}
 */
export function auditSemanticParity(rootDir = defaultRootDir) {
  const config = loadConfig(rootDir);
  const parsed = parseDesignPlatformCss(
    fs.readFileSync(path.join(rootDir, config.source), 'utf8'),
  );
  /** @type {string[]} */
  const mismatches = [];

  for (const [targetName, target] of Object.entries(config.targets)) {
    const rawText = fs.readFileSync(path.join(rootDir, target.output), 'utf8').replace(/\r\n/g, '\n');
    if (target.format === 'kotlin') {
      const expected = renderKotlinTarget(target, config);
      if (rawText !== expected) {
        mismatches.push(`${targetName} (${target.output}): does not match generated SSOT palette output`);
      }
      continue;
    }
    const { light, dark } = parseMirrorScopes(extractMirrorCss(target, rawText));
    const lightAllow = target.overrides?.light ?? {};
    const darkAllow = target.overrides?.dark ?? {};
    auditScopeTokens(targetName, 'light', light, [light], lightAllow, parsed, mismatches);
    auditScopeTokens(targetName, 'dark', dark, [dark, light], darkAllow, parsed, mismatches);
    auditMissingDarkTokens(targetName, light, dark, darkAllow, parsed, mismatches);
  }
  return mismatches;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { outputs } = generateTokenMirrors(defaultRootDir, { write: true });
  console.log(`[tokens] generated ${outputs.length} token mirrors`);
}
