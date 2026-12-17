'use strict';

const os = require('node:os');
const { setWindowAcrylic } = require('./window-acrylic');
const { readSystemTransparencyEnabled } = require('./window-transparency');

/** @typedef {'acrylic' | 'crystal' | 'none'} WindowMaterial */

/**
 * @typedef {Object} WindowMaterialOptions
 * @property {boolean} [transparent]
 * @property {string} [restoreColor]
 * @property {number} [tintArgb]
 * @property {boolean} [systemTransparencyEnabled]
 * @property {boolean} [crystalFrost]
 * @property {{ setBackgroundColor?: (color: string) => void } | null} [view]
 */

/**
 * @typedef {Object} MaterialWindowLike
 * @property {() => boolean} [isDestroyed]
 * @property {(material: 'auto' | 'none' | 'mica' | 'acrylic' | 'tabbed') => void} [setBackgroundMaterial]
 * @property {(backgroundColor: string) => void} [setBackgroundColor]
 */

/** `additionalArguments` flag that advertises native acrylic support to the harness preload. */
const WINDOW_MATERIAL_ARGUMENT = '--dshd-window-material=acrylic';
const WINDOW_CRYSTAL_ARGUMENT = '--dshd-window-material=crystal';
const WINDOW_TRANSPARENCY_DISABLED_ARGUMENT = '--dshd-window-transparency-disabled=1';

/** First Windows build whose frame honors `setBackgroundMaterial('acrylic')` (Windows 11 22H2). */
const ACRYLIC_MINIMUM_WINDOWS_BUILD = 22621;

/** DirectComposition luminosity balancing veils (ARGB) for Win11 Fluent Acrylic parity without double-darkening desktop wallpaper. */
const LIGHT_ACRYLIC_LUMINOSITY_TINT = 0x12F8FAFC;
const DARK_ACRYLIC_LUMINOSITY_TINT = 0x1412141A;
const LIGHT_CRYSTAL_FROST_TINT = 0x08F8FAFC;
const DARK_CRYSTAL_FROST_TINT = 0x0812141A;

/** @type {WeakSet<object>} */
const acrylicWindows = new WeakSet();

/** @type {WeakSet<object>} */
const crystalWindows = new WeakSet();

/** @type {WeakSet<object>} */
const crystalFrostedWindows = new WeakSet();

/** @type {WeakSet<object>} */
const transparentMaterialWindows = new WeakSet();

/** @type {WeakMap<object, string>} */
const restoreColors = new WeakMap();

/**
 * Whether `value` is a CSS color string accepted for window background restoration.
 * Rejects fully transparent `#0000` / `#00000000` so an acrylic clear never overwrites
 * the last opaque chrome palette.
 * @param {unknown} value
 * @returns {value is string}
 */
function isValidChromeColor(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!/^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(trimmed)) {
    return false;
  }
  return !/^#(?:0{4}|0{8})$/iu.test(trimmed);
}

/**
 * Parse a `#rgb`, `#rrggbb`, `#rrggbbaa`, or `rgb(r, g, b)` color into `[r, g, b]` bytes.
 * @param {unknown} value
 * @returns {[number, number, number] | null}
 */
function parseRgbBytes(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.exec(trimmed);
  if (hexMatch) {
    const raw = hexMatch[1];
    if (raw.length === 8 && raw.slice(6, 8).toLowerCase() === '00') return null;
    const full = raw.length === 3
      ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`
      : raw.slice(0, 6);
    return [
      Number.parseInt(full.slice(0, 2), 16),
      Number.parseInt(full.slice(2, 4), 16),
      Number.parseInt(full.slice(4, 6), 16),
    ];
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/iu.exec(trimmed);
  if (!rgbMatch) return null;
  if (rgbMatch[4] !== undefined) {
    const rawAlpha = rgbMatch[4].trim();
    const alpha = rawAlpha.endsWith('%') ? Number.parseFloat(rawAlpha) / 100 : Number.parseFloat(rawAlpha);
    if (!Number.isFinite(alpha) || alpha <= 0) return null;
  }
  const chan = (/** @type {string} */ token) => (token.endsWith('%') ? (Number.parseFloat(token) / 100) * 255 : Number.parseFloat(token));
  const r = chan(rgbMatch[1]);
  const g = chan(rgbMatch[2]);
  const b = chan(rgbMatch[3]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
  return [
    Math.max(0, Math.min(255, Math.round(r))),
    Math.max(0, Math.min(255, Math.round(g))),
    Math.max(0, Math.min(255, Math.round(b))),
  ];
}

/**
 * Derive a low-saturation, hue-preserving DirectComposition ARGB luminosity veil
 * from a theme's base chrome color. Preserves the veil alpha of the fallback
 * preset while keeping dark tints anchored in `[14..34]` and light tints in
 * `[236..252]` so vivid custom themes never wash out or muddy the glass.
 * @param {unknown} color
 * @param {number} lightFallback
 * @param {number} darkFallback
 * @returns {number | null}
 */
function deriveThemeTintArgb(color, lightFallback, darkFallback) {
  const rgb = parseRgbBytes(color);
  if (!rgb) return null;
  const [r, g, b] = rgb;
  const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const isDark = (gray / 255) < 0.35;
  const fallback = isDark ? darkFallback : lightFallback;
  const alpha = (fallback >>> 24) & 0xff;
  const targetLuma = isDark
    ? Math.max(14, Math.min(34, gray))
    : Math.max(236, Math.min(252, gray));
  const dr = r - gray;
  const dg = g - gray;
  const db = b - gray;
  const maxOffset = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db));
  const chromaCap = isDark ? 24 : 28;
  const scale = maxOffset > chromaCap ? chromaCap / maxOffset : 1;
  const outR = Math.max(0, Math.min(255, Math.round(targetLuma + dr * scale)));
  const outG = Math.max(0, Math.min(255, Math.round(targetLuma + dg * scale)));
  const outB = Math.max(0, Math.min(255, Math.round(targetLuma + db * scale)));
  return (((alpha << 24) | (outR << 16) | (outG << 8) | outB) >>> 0);
}

/**
 * Choose a subtle DirectComposition luminosity veil matching the active theme's
 * hue and luminance, falling back to neutral light/dark defaults when no theme
 * chrome color is known.
 * @param {object} win
 * @param {WindowMaterialOptions} [options]
 * @param {number} [lightTint]
 * @param {number} [darkTint]
 */
function resolveTintForMode(win, options = {}, lightTint = LIGHT_ACRYLIC_LUMINOSITY_TINT, darkTint = DARK_ACRYLIC_LUMINOSITY_TINT) {
  if (typeof options.tintArgb === 'number' && Number.isFinite(options.tintArgb)) {
    return options.tintArgb >>> 0;
  }
  const fromCached = deriveThemeTintArgb(restoreColors.get(win), lightTint, darkTint);
  if (fromCached !== null) {
    return fromCached;
  }
  const fromRestore = deriveThemeTintArgb(options.restoreColor, lightTint, darkTint);
  if (fromRestore !== null) {
    return fromRestore;
  }
  try {
    const { nativeTheme } = require('electron');
    if (nativeTheme && typeof nativeTheme.shouldUseDarkColors === 'boolean') {
      return nativeTheme.shouldUseDarkColors ? darkTint : lightTint;
    }
  } catch {
    // Electron may be unavailable in pure unit tests.
  }
  return lightTint;
}

/**
 * Choose a DirectComposition frosted acrylic preset token matching light or dark chrome.
 * @param {object} win
 * @param {WindowMaterialOptions} [options]
 */
function resolveAcrylicTintArgb(win, options = {}) {
  return resolveTintForMode(win, options, LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT);
}

/**
 * Choose a lighter DirectComposition frosted crystal preset token matching light or dark chrome.
 * @param {object} win
 * @param {WindowMaterialOptions} [options]
 */
function resolveCrystalFrostTintArgb(win, options = {}) {
  return resolveTintForMode(win, options, LIGHT_CRYSTAL_FROST_TINT, DARK_CRYSTAL_FROST_TINT);
}

/**
 * Whether this host can render Windows 11 22H2+ native acrylic behind a frame.
 * @param {NodeJS.Platform} [platform]
 * @param {string} [osRelease]
 * @returns {boolean}
 */
function windowsAcrylicSupported(platform = process.platform, osRelease = os.release()) {
  if (platform !== 'win32' || typeof osRelease !== 'string') {
    return false;
  }
  const buildText = osRelease.split('.')[2] ?? '';
  if (!/^\d+$/.test(buildText)) {
    return false;
  }
  const build = Number(buildText);
  return Number.isInteger(build) && build >= ACRYLIC_MINIMUM_WINDOWS_BUILD;
}

/**
 * Whether this host can render native crystal/mica backdrop material (Windows 11 22H2+ DWM).
 * Under opaque native Win11 framing, `'crystal'` maps to lightweight DWM `'mica'`.
 * @param {NodeJS.Platform} [platform]
 * @param {string} [osRelease]
 * @returns {boolean}
 */
function windowsCrystalSupported(platform = process.platform, osRelease = os.release()) {
  return windowsAcrylicSupported(platform, osRelease);
}

/**
 * Validate a material value sent by the harness preload.
 * @param {unknown} material
 * @returns {material is WindowMaterial}
 */
function isValidWindowMaterial(material) {
  return material === 'acrylic' || material === 'crystal' || material === 'none';
}

/**
 * Whether `win` currently has the native acrylic material active.
 * @param {object | null | undefined} win
 * @returns {boolean}
 */
function hasAcrylicMaterial(win) {
  return Boolean(win && acrylicWindows.has(win));
}

/**
 * Whether `win` currently has full-window crystal transparency active.
 * @param {object | null | undefined} win
 * @returns {boolean}
 */
function hasCrystalMaterial(win) {
  return Boolean(win && crystalWindows.has(win));
}

/**
 * Cache the latest opaque chrome fill reported for `win` so turning acrylic
 * off on a non-transparent host window restores the document's palette. Also
 * updates the active native acrylic luminosity veil when light/dark flips.
 * @param {object | null | undefined} win
 * @param {unknown} color
 */
function rememberChromeColor(win, color) {
  if (!win || !isValidChromeColor(color)) return;
  const trimmed = color.trim();
  if (restoreColors.get(win) === trimmed) return;
  restoreColors.set(win, trimmed);
  if (!transparentMaterialWindows.has(win)) return;
  if (hasAcrylicMaterial(win)) {
    setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), true, {
      tintArgb: resolveAcrylicTintArgb(win),
    });
  } else if (crystalFrostedWindows.has(win)) {
    setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), true, {
      tintArgb: resolveCrystalFrostTintArgb(win),
    });
  }
}

/**
 * @param {object} win
 * @returns {WindowMaterial}
 */
function currentWindowMaterial(win) {
  if (acrylicWindows.has(win)) return 'acrylic';
  if (crystalWindows.has(win)) return 'crystal';
  return 'none';
}

/**
 * @param {WindowMaterialOptions} [options]
 * @returns {boolean}
 */
function resolveSystemTransparencyEnabled(options = {}) {
  if (typeof options.systemTransparencyEnabled === 'boolean') {
    return options.systemTransparencyEnabled;
  }
  return readSystemTransparencyEnabled();
}

/**
 * @param {MaterialWindowLike} win
 * @param {WindowMaterial} material
 * @param {WindowMaterial} previous
 * @param {WindowMaterialOptions} [options]
 * @returns {boolean}
 */
function applyTransparentMaterial(win, material, previous, options = {}) {
  transparentMaterialWindows.add(win);
  if (material === 'acrylic') {
    crystalFrostedWindows.delete(win);
    return setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), true, {
      tintArgb: resolveAcrylicTintArgb(win, options),
    });
  }
  if (material === 'crystal') {
    const crystalFrostWanted = typeof options.crystalFrost === 'boolean'
      ? options.crystalFrost
      : windowsAcrylicSupported();
    const useCrystalFrost = crystalFrostWanted && resolveSystemTransparencyEnabled(options);
    if (useCrystalFrost) {
      const frosted = setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), true, {
        tintArgb: resolveCrystalFrostTintArgb(win, options),
      });
      if (frosted) {
        crystalFrostedWindows.add(win);
      } else {
        crystalFrostedWindows.delete(win);
      }
      return true;
    }
    const hadCrystalFrost = crystalFrostedWindows.has(win);
    crystalFrostedWindows.delete(win);
    if (previous === 'acrylic' || hadCrystalFrost) {
      return setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), false);
    }
    return true;
  }
  const hadFrost = previous === 'acrylic' || crystalFrostedWindows.has(win);
  crystalFrostedWindows.delete(win);
  if (hadFrost) {
    return setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), false);
  }
  return true;
}

/**
 * @param {MaterialWindowLike} win
 * @param {WindowMaterial} material
 * @param {WindowMaterialOptions} options
 * @returns {boolean}
 */
function applyOpaqueMaterial(win, material, options) {
  if (typeof win.setBackgroundMaterial !== 'function') return false;
  const nativeMaterial = material === 'acrylic'
    ? 'acrylic'
    : material === 'crystal'
      ? 'mica'
      : 'none';
  win.setBackgroundMaterial(nativeMaterial);
  const fallback = isValidChromeColor(options.restoreColor) ? options.restoreColor.trim() : '';
  const color = nativeMaterial === 'none' ? (restoreColors.get(win) || fallback) : '#00000000';
  if (color) {
    if (typeof win.setBackgroundColor === 'function') win.setBackgroundColor(color);
    if (typeof options.view?.setBackgroundColor === 'function') options.view.setBackgroundColor(color);
  }
  return true;
}

/**
 * @param {object} win
 * @param {WindowMaterial} material
 */
function commitWindowMaterialState(win, material) {
  if (material === 'acrylic') {
    acrylicWindows.add(win);
    crystalWindows.delete(win);
  } else if (material === 'crystal') {
    acrylicWindows.delete(win);
    crystalWindows.add(win);
  } else {
    acrylicWindows.delete(win);
    crystalWindows.delete(win);
  }
}

/**
 * Apply `'acrylic'`, `'crystal'`, or `'none'` onto `win`.
 * - `'acrylic'`: enables Win11 DWM HostBackdropBrush + luminosity balancing veil.
 * - `'crystal'`: disables DWM HostBackdropBrush while preserving transparent `#00000000`
 *   so the full window reveals the clear desktop on Windows 10 and Windows 11.
 * - `'none'`: disables DWM HostBackdropBrush and restores opaque background on non-transparent windows.
 * @param {MaterialWindowLike | null | undefined} win
 * @param {unknown} material
 * @param {WindowMaterialOptions} [options]
 * @returns {boolean}
 */
function applyWindowMaterial(win, material, options = {}) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return false;
  }
  if (!isValidWindowMaterial(material)) return false;

  const previous = currentWindowMaterial(win);
  if (material === 'none' && previous === 'none') return true;

  const needsSystemTransparencyCheck = material === 'acrylic' || (material === 'crystal' && !options.transparent);
  const effectiveMaterial = needsSystemTransparencyCheck && !resolveSystemTransparencyEnabled(options)
    ? 'none'
    : material;
  if (effectiveMaterial === previous) return true;

  try {
    const ok = options.transparent
      ? applyTransparentMaterial(win, effectiveMaterial, previous, options)
      : applyOpaqueMaterial(win, effectiveMaterial, options);
    if (!ok) return false;
  } catch (error) {
    console.warn('[window-material] Failed to apply window material:', error);
    if (effectiveMaterial !== 'acrylic') acrylicWindows.delete(win);
    if (effectiveMaterial !== 'crystal') {
      crystalWindows.delete(win);
      crystalFrostedWindows.delete(win);
    }
    return false;
  }

  commitWindowMaterialState(win, effectiveMaterial);
  return true;
}

/**
 * Reset `win` back to `'none'` only if this module had enabled acrylic or crystal on it.
 * Used when the harness view detaches back to the boot document or closes.
 * @param {MaterialWindowLike | null | undefined} win
 * @param {WindowMaterialOptions} [options]
 * @returns {boolean}
 */
function resetWindowMaterial(win, options = {}) {
  if (!hasAcrylicMaterial(win) && !hasCrystalMaterial(win)) {
    return false;
  }
  return applyWindowMaterial(win, 'none', options);
}

/**
 * Reconcile active native backdrop visuals when OS "Transparency effects" toggles.
 * Disabling OS transparency removes `HostBackdropBrush` on both acrylic (restoring opaque
 * theme) and crystal (keeping `#00000000` clear transparency free of DWM's solid-black fallback).
 * @param {MaterialWindowLike | null | undefined} win
 * @param {boolean} enabled
 * @param {WindowMaterialOptions} [options]
 * @returns {boolean}
 */
function syncWindowMaterialForSystemTransparency(win, enabled, options = {}) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return false;
  }
  if (!enabled) {
    if (hasAcrylicMaterial(win)) {
      return applyWindowMaterial(win, 'none', { ...options, systemTransparencyEnabled: false });
    }
    if (hasCrystalMaterial(win)) {
      if (!transparentMaterialWindows.has(win)) {
        return applyWindowMaterial(win, 'none', { ...options, systemTransparencyEnabled: false });
      }
      if (crystalFrostedWindows.has(win)) {
        crystalFrostedWindows.delete(win);
        return setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), false);
      }
    }
    return true;
  }
  if (
    hasCrystalMaterial(win)
    && !crystalFrostedWindows.has(win)
    && transparentMaterialWindows.has(win)
    && (typeof options.crystalFrost === 'boolean' ? options.crystalFrost : windowsAcrylicSupported())
  ) {
    const frosted = setWindowAcrylic(/** @type {Electron.BrowserWindow} */ (win), true, {
      tintArgb: resolveCrystalFrostTintArgb(win, options),
    });
    if (frosted) {
      crystalFrostedWindows.add(win);
    }
    return frosted;
  }
  return true;
}

module.exports = {
  WINDOW_MATERIAL_ARGUMENT,
  WINDOW_CRYSTAL_ARGUMENT,
  WINDOW_TRANSPARENCY_DISABLED_ARGUMENT,
  ACRYLIC_MINIMUM_WINDOWS_BUILD,
  LIGHT_ACRYLIC_LUMINOSITY_TINT,
  DARK_ACRYLIC_LUMINOSITY_TINT,
  LIGHT_CRYSTAL_FROST_TINT,
  DARK_CRYSTAL_FROST_TINT,
  deriveThemeTintArgb,
  windowsAcrylicSupported,
  windowsCrystalSupported,
  isValidWindowMaterial,
  hasAcrylicMaterial,
  hasCrystalMaterial,
  rememberChromeColor,
  applyWindowMaterial,
  resetWindowMaterial,
  syncWindowMaterialForSystemTransparency,
};
