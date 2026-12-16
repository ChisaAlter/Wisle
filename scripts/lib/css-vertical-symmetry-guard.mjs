// Pure CSS vertical-symmetry & desktop-tab-bar optical centering scanner
// shared by `scripts/check-regression-guards.mjs` (zero third-party
// dependencies so the guard runs standalone before `npm ci`).

import { stripCssComments } from './css-outline-guard.mjs';

const NESTED_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|document)\b/i;
const EXCLUDED_NOWRAP_SELECTOR_RE = /(?:multiline|textarea|(?<![a-zA-Z])(?:pre|code|Pre|Code|PRE|CODE)(?![a-z])|(?<=[a-z])(?:Pre|Code)(?![a-z]))/;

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
 * Parse declarations inside a CSS rule body into ordered `[prop, value]` pairs.
 * @param {string} body
 * @returns {Array<{ prop: string, value: string }>}
 */
function parseDeclarations(body) {
  /** @type {Array<{ prop: string, value: string }>} */
  const decls = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < body.length) {
        i += 1;
        current += body[i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) {
      pushDeclaration(current, decls);
      current = '';
      continue;
    }
    current += ch;
  }
  pushDeclaration(current, decls);
  return decls;
}

/**
 * @param {string} raw
 * @param {Array<{ prop: string, value: string }>} out
 */
function pushDeclaration(raw, out) {
  const trimmed = raw.trim();
  if (!trimmed) return;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return;
  const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
  const value = trimmed.slice(colonIdx + 1).replace(/\s*!important\s*$/i, '').trim();
  if (prop && value) out.push({ prop, value });
}

/**
 * Split a CSS property value into top-level whitespace-separated tokens.
 * @param {string} value
 * @returns {string[]}
 */
function splitValueTokens(value) {
  /** @type {string[]} */
  const tokens = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < value.length) {
        i += 1;
        current += value[i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(ch) && depth === 0) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Parse a numeric CSS length token in px/rem/0 into `{ unit, value }` or `null`.
 * @param {string | null} token
 * @returns {{ unit: 'zero' | 'px' | 'rem', value: number } | null}
 */
function parseLengthToken(token) {
  if (!token) return null;
  const trimmed = token.trim();
  if (/^[+-]?(?:0(?:\.0+)?|\.0+)(?:px|rem|em|pt|ch|ex|vw|vh|%)?$/i.test(trimmed)) {
    return { unit: 'zero', value: 0 };
  }
  const pxMatch = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))px$/i.exec(trimmed);
  if (pxMatch) return { unit: 'px', value: Number.parseFloat(pxMatch[1]) };
  const remMatch = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))rem$/i.exec(trimmed);
  if (remMatch) return { unit: 'rem', value: Number.parseFloat(remMatch[1]) * 16 };
  return null;
}

/**
 * Resolve effective vertical padding tokens from ordered rule declarations.
 * @param {Array<{ prop: string, value: string }>} decls
 * @returns {{ top: string | null, bottom: string | null }}
 */
function resolveVerticalPadding(decls) {
  /** @type {string | null} */
  let top = null;
  /** @type {string | null} */
  let bottom = null;
  for (const { prop, value } of decls) {
    if (prop === 'padding') {
      const parts = splitValueTokens(value);
      if (parts.length === 1) {
        top = parts[0];
        bottom = parts[0];
      } else if (parts.length === 2) {
        top = parts[0];
        bottom = parts[0];
      } else if (parts.length === 3 || parts.length === 4) {
        top = parts[0];
        bottom = parts[2];
      }
    } else if (prop === 'padding-block') {
      const parts = splitValueTokens(value);
      if (parts.length === 1) {
        top = parts[0];
        bottom = parts[0];
      } else if (parts.length === 2) {
        top = parts[0];
        bottom = parts[1];
      }
    } else if (prop === 'padding-top' || prop === 'padding-block-start') {
      top = value;
    } else if (prop === 'padding-bottom' || prop === 'padding-block-end') {
      bottom = value;
    }
  }
  return { top, bottom };
}

/**
 * Check whether two parsed vertical padding lengths are asymmetric by >= 1px.
 * @param {string | null} topToken
 * @param {string | null} bottomToken
 * @returns {{ top: string, bottom: string, direction: 'downward' | 'upward' } | null}
 */
function checkAsymmetricVerticalPadding(topToken, bottomToken) {
  if (!topToken && !bottomToken) return null;
  const effectiveTop = topToken ?? '0';
  const effectiveBottom = bottomToken ?? '0';
  const topParsed = parseLengthToken(effectiveTop);
  const bottomParsed = parseLengthToken(effectiveBottom);
  if (!topParsed || !bottomParsed) return null;
  if (topParsed.value - bottomParsed.value >= 1) {
    return { top: effectiveTop, bottom: effectiveBottom, direction: 'downward' };
  }
  if (bottomParsed.value - topParsed.value >= 1) {
    return { top: effectiveTop, bottom: effectiveBottom, direction: 'upward' };
  }
  return null;
}

/**
 * Return the final declared value of a CSS property inside a rule, or `null`.
 * @param {Array<{ prop: string, value: string }>} decls
 * @param {string} targetProp
 * @returns {string | null}
 */
function lastDeclarationValue(decls, targetProp) {
  for (let i = decls.length - 1; i >= 0; i -= 1) {
    if (decls[i].prop === targetProp) return decls[i].value;
  }
  return null;
}

/**
 * Check whether a rule has a property matching an exact normalized value.
 * @param {Array<{ prop: string, value: string }>} decls
 * @param {string} targetProp
 * @param {RegExp} valueRe
 */
function hasDeclaration(decls, targetProp, valueRe) {
  const val = lastDeclarationValue(decls, targetProp);
  return val !== null && valueRe.test(val);
}

/**
 * Normalize whitespace inside a CSS selector for allowlist & exact-match checks.
 * @param {string} selector
 * @returns {string}
 */
function normalizeSelector(selector) {
  return selector.replace(/\s+/g, ' ').trim();
}

/**
 * Whether a selector is the structural 1px `#dshd-frame-ring` compensation rule on `.desktopTopbar`.
 * @param {string} selector
 * @returns {boolean}
 */
function isDesktopTopbarRingSelector(selector) {
  return selector.includes(':not([data-window-maximized])')
    && selector.includes(':not([data-fullscreen])')
    && selector.includes(':not([data-native-window-frame])')
    && /\.desktopTopbar\b/.test(selector);
}

/**
 * Whether a rule defines a compact single-line `border-box` flex bar/control (`height <= 48px`).
 * @param {Array<{ prop: string, value: string }>} decls
 * @returns {boolean}
 */
function isCompactBorderBoxFlexCenter(decls) {
  if (!hasDeclaration(decls, 'display', /^(?:inline-)?flex$/i)) return false;
  if (!hasDeclaration(decls, 'align-items', /^center$/i)) return false;
  if (!hasDeclaration(decls, 'box-sizing', /^border-box$/i)) return false;
  const h = parseLengthToken(lastDeclarationValue(decls, 'height'));
  return Boolean(h && h.value > 0 && h.value <= 48);
}

/**
 * Find compact single-line rules (`white-space: nowrap` or `border-box` flex-centered
 * controls with `height <= 48px`, excluding `multiline`, `textarea`, `pre`, `code`, and
 * explicit structural allowlist entries) that declare asymmetric vertical padding
 * (`|padding-top - padding-bottom| >= 1px`).
 * @param {string} cssText
 * @param {{ allowlist?: ReadonlySet<string> }} [options]
 * @returns {Array<{ selector: string, top: string, bottom: string, direction: 'downward' | 'upward' }>}
 */
export function findAsymmetricSingleLinePadding(cssText, options = {}) {
  const allowlist = options.allowlist;
  const rules = extractCssRules(stripCssComments(cssText));
  /** @type {Array<{ selector: string, top: string, bottom: string, direction: 'downward' | 'upward' }>} */
  const issues = [];
  for (const { selector, body } of rules) {
    const decls = parseDeclarations(body);
    const hasNowrap = hasDeclaration(decls, 'white-space', /^nowrap$/i);
    if (!hasNowrap && !isCompactBorderBoxFlexCenter(decls)) continue;
    const activeSelectors = splitSelectors(selector)
      .map(normalizeSelector)
      .filter((s) => (
        !EXCLUDED_NOWRAP_SELECTOR_RE.test(s)
        && !isDesktopTopbarRingSelector(s)
        && !(allowlist && allowlist.has(s))
      ));
    if (activeSelectors.length === 0) continue;
    const { top, bottom } = resolveVerticalPadding(decls);
    const violation = checkAsymmetricVerticalPadding(top, bottom);
    if (violation) {
      issues.push({
        selector: activeSelectors.join(', '),
        top: violation.top,
        bottom: violation.bottom,
        direction: violation.direction,
      });
    }
  }
  return issues;
}

/**
 * Verify `SessionTabBar.module.css` vertical-symmetry invariants:
 * - `.title` avoids asymmetric vertical padding (`padding-top` and `padding-bottom >= 1px` both break CJK/Latin parity)
 * - `.bar` and `.strip` retain `height: 100%`
 * @param {string} cssText
 * @returns {string[]}
 */
export function findSessionTabBarSymmetryViolations(cssText) {
  const rules = extractCssRules(stripCssComments(cssText));
  /** @type {string[]} */
  const issues = [];
  let titleRule = null;
  let hasBarHeight100 = false;
  let hasStripHeight100 = false;
  for (const { selector, body } of rules) {
    const sels = splitSelectors(selector).map(normalizeSelector);
    const decls = parseDeclarations(body);
    if (sels.includes('.title')) titleRule = decls;
    if (sels.includes('.bar') && hasDeclaration(decls, 'height', /^100%$/)) hasBarHeight100 = true;
    if (sels.includes('.strip') && hasDeclaration(decls, 'height', /^100%$/)) hasStripHeight100 = true;
  }
  if (!titleRule) {
    issues.push('SessionTabBar.module.css missing `.title` rule');
  } else {
    const { top, bottom } = resolveVerticalPadding(titleRule);
    const topParsed = parseLengthToken(top ?? '0');
    const bottomParsed = parseLengthToken(bottom ?? '0');
    if (topParsed && topParsed.value > 0) {
      issues.push(`SessionTabBar.module.css \`.title\` must not declare positive padding-top (${top})`);
    }
    if (bottomParsed && bottomParsed.value >= 1) {
      issues.push(`SessionTabBar.module.css \`.title\` must not declare upward padding-bottom (${bottom}) that shifts CJK glyphs above the leading icon`);
    }
  }
  if (!hasBarHeight100) {
    issues.push('SessionTabBar.module.css `.bar` must retain `height: 100%`');
  }
  if (!hasStripHeight100) {
    issues.push('SessionTabBar.module.css `.strip` must retain `height: 100%`');
  }
  return issues;
}

/**
 * Verify `AppFrame.module.css` desktop topbar vertical-symmetry invariants:
 * - Non-maximized/non-fullscreen/non-native-frame `.desktopTopbar` retains `padding-top: 1px` for `#dshd-frame-ring`
 * - `.topbarLeading` and `.topbarTabs` retain `height: 100%`
 * @param {string} cssText
 * @returns {string[]}
 */
export function findAppFrameTopbarSymmetryViolations(cssText) {
  const rules = extractCssRules(stripCssComments(cssText));
  /** @type {string[]} */
  const issues = [];
  let hasRingCompensation = false;
  let hasLeadingHeight100 = false;
  let hasTabsHeight100 = false;
  for (const { selector, body } of rules) {
    const sels = splitSelectors(selector).map(normalizeSelector);
    const decls = parseDeclarations(body);
    if (sels.some(isDesktopTopbarRingSelector)) {
      const { top } = resolveVerticalPadding(decls);
      const parsed = parseLengthToken(top);
      if (parsed && Math.abs(parsed.value - 1) < 1e-6) hasRingCompensation = true;
    }
    if (sels.includes('.topbarLeading') && hasDeclaration(decls, 'height', /^100%$/)) {
      hasLeadingHeight100 = true;
    }
    if (sels.includes('.topbarTabs') && hasDeclaration(decls, 'height', /^100%$/)) {
      hasTabsHeight100 = true;
    }
  }
  if (!hasRingCompensation) {
    issues.push('AppFrame.module.css must retain non-maximized/non-fullscreen/non-native-frame `.desktopTopbar` `padding-top: 1px` for `#dshd-frame-ring`');
  }
  if (!hasLeadingHeight100) {
    issues.push('AppFrame.module.css `.topbarLeading` must retain `height: 100%`');
  }
  if (!hasTabsHeight100) {
    issues.push('AppFrame.module.css `.topbarTabs` must retain `height: 100%`');
  }
  return issues;
}

/**
 * Whether a CSS `border-top` / `border-bottom` value consumes layout thickness.
 * @param {string | null} value
 * @returns {boolean}
 */
function hasLayoutBorderThickness(value) {
  if (!value) return false;
  const trimmed = value.trim();
  if (/^(?:none|hidden|initial|unset)$/i.test(trimmed)) return false;
  const first = splitValueTokens(trimmed)[0];
  if (!first) return false;
  const parsed = parseLengthToken(first);
  if (parsed) return parsed.value > 0;
  return true;
}

/**
 * Verify fixed-height `border-box` desktop-tabs 44px single-row header bars do not
 * declare one-sided height-eating `border-bottom` or `border-top` rules (which shrink
 * the 44px interior to 43.5px and snap 30px flex controls onto half-pixel boundaries).
 * @param {string} cssText
 * @param {'conversation' | 'sidebar-right'} kind
 * @returns {string[]}
 */
export function findDesktopSingleRowHeaderBorderViolations(cssText, kind) {
  const rules = extractCssRules(stripCssComments(cssText));
  const targetLabel = kind === 'conversation'
    ? "ConversationRoot.module.css `.header[data-desktop-single-header='true']`"
    : 'SidebarRight.module.css `:global([data-desktop-tabs]) .panel :global([data-dockkit-strip])`';
  /** @param {string} sel */
  const matchesTarget = (sel) => (kind === 'conversation'
    ? sel === ".header[data-desktop-single-header='true']"
      || sel === '.header[data-desktop-single-header="true"]'
    : sel === ':global([data-desktop-tabs]) .panel :global([data-dockkit-strip])');

  /** @type {Array<{ prop: string, value: string }> | null} */
  let matchedDecls = null;
  for (const { selector, body } of rules) {
    const sels = splitSelectors(selector).map(normalizeSelector);
    if (sels.some(matchesTarget)) {
      matchedDecls = matchedDecls ? [...matchedDecls, ...parseDeclarations(body)] : parseDeclarations(body);
    }
  }
  /** @type {string[]} */
  const issues = [];
  if (!matchedDecls) {
    issues.push(`${targetLabel} rule missing`);
    return issues;
  }
  if (!hasDeclaration(matchedDecls, 'height', /^44px$/i)) {
    issues.push(`${targetLabel} must retain \`height: 44px\``);
  }
  const bb = lastDeclarationValue(matchedDecls, 'border-bottom');
  const bt = lastDeclarationValue(matchedDecls, 'border-top');
  const hasBb = hasLayoutBorderThickness(bb);
  const hasBt = hasLayoutBorderThickness(bt);
  if (hasBb !== hasBt) {
    const side = hasBb ? `border-bottom: ${bb}` : `border-top: ${bt}`;
    issues.push(
      `${targetLabel} must not declare height-eating one-sided \`${side}\` inside 44px border-box (use box-shadow or ::after hairline so top/bottom interior clearance stays symmetric)`,
    );
  }
  return issues;
}
