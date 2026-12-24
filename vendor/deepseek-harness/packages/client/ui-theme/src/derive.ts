/**
 * OKLCH perceptually uniform seed-color derivation into `--dsw-alias-*` and
 * direct `--dsh-*` desktop shell semantic tokens (single source of truth).
 */

import type { ThemeSeeds, ThemeTokens } from './theme-family.ts'

type Rgb = { r: number; g: number; b: number }
type Oklch = { L: number; C: number; H: number }

const STATUS_PALETTE = {
  light: {
    destructive: '#c53b2c',
    success: '#0a7d5d',
    warning: '#a95a00',
  },
  dark: {
    destructive: '#ff7b72',
    success: '#3fb950',
    warning: '#d29922',
  },
} as const

/**
 * Minimum WCAG contrast of `--dsw-specific-sidebar-nav-item-active` against
 * `--dsw-alias-bg-layer-2` (settings nav and chat sidebar sit on raised fills).
 */
export const NAV_ITEM_ACTIVE_MIN_CONTRAST = 1.25

/** Stronger selected-row wash used by settings nav and accented session rows. */
export const NAV_ITEM_ACTIVE_ACCENT_MIN_CONTRAST = 1.4

/**
 * Derive semantic alias and desktop-shell tokens from three seed colors and
 * contrast using OKLCH perceptual lightness & chroma-protected tinting.
 *
 * Three-axis color protection:
 * 1. Tinted canvases (`C_bg >= 0.012`, e.g. Paper/Celadon/Violet/Amber) keep
 *    their native hue across every elevation step without bleaching to flat gray.
 * 2. Neutral canvases (`C_bg < 0.012`) receive a subtle, chroma-capped brand
 *    breath on outer chrome while reading surfaces stay crisp and neutral.
 * 3. High-contrast (`contrast >= 60`) or achromatic-accent families clamp surface
 *    chroma to zero for pure monochrome clarity.
 *
 * @param seeds - accent / background / foreground plus optional overrides.
 * @param colorScheme - explicit palette half; inferred from background luminance when omitted.
 * @returns unified `--dsw-*` + `--dsh-*` semantic variable map.
 */
export function deriveThemeTokens(seeds: ThemeSeeds, colorScheme?: 'light' | 'dark'): ThemeTokens {
  return derivePalette(seeds, colorScheme, false)
}

/**
 * Compute only the surfaces used in one theme-library thumbnail, without
 * deriving the entire typography, contrast and interaction palette per tile.
 * @param seeds - palette seeds and optional exact overrides.
 * @param colorScheme - half of the theme shown in the thumbnail.
 * @returns the same three surface colors as the applied theme.
 */
export function deriveThemePreview(seeds: ThemeSeeds, colorScheme: 'light' | 'dark'): ThemeTokens {
  return derivePalette(seeds, colorScheme, true)
}

function derivePalette(seeds: ThemeSeeds, colorScheme: 'light' | 'dark' | undefined, preview: boolean): ThemeTokens {
  const contrastFactor = clamp(seeds.contrast / 100, 0, 1)
  const isDark = colorScheme ? colorScheme === 'dark' : getRelativeLuminance(seeds.background) < 0.25
  const stepScale = 0.8 + 0.45 * contrastFactor

  const bgLch = hexToOklch(seeds.background)
  const fgLch = hexToOklch(seeds.foreground)
  const acLch = hexToOklch(seeds.accent)

  const achromaticTheme = seeds.contrast >= 60 || acLch.C < 0.02
  const tintedCanvas = bgLch.C >= (isDark ? 0.007 : 0.010)
  const surfaceHue = tintedCanvas ? bgLch.H : acLch.H
  const chromeChromaCap = achromaticTheme ? 0 : Math.min(acLch.C * 0.14, isDark ? 0.018 : 0.014)
  const cardChromaCap = achromaticTheme ? 0 : Math.min(acLch.C * 0.06, isDark ? 0.01 : 0.006)

  const frameC = achromaticTheme
    ? 0
    : tintedCanvas
      ? Math.min(bgLch.C * (isDark ? 1.05 : 1.12), 0.024)
      : chromeChromaCap
  const cardC = achromaticTheme
    ? 0
    : tintedCanvas
      ? Math.min(bgLch.C * (isDark ? 0.85 : 0.72), isDark ? 0.018 : 0.018)
      : cardChromaCap
  const raisedC = achromaticTheme
    ? 0
    : tintedCanvas
      ? Math.min(bgLch.C * (isDark ? 0.9 : 0.48), isDark ? 0.02 : 0.014)
      : chromeChromaCap * 0.85

  let frameBg: string
  let sidebarBg: string
  let surfaceBg: string
  let codeblockBg: string
  let codeblockHeaderBg: string
  let rowSelectedBg: string
  let darkCardBg: string
  let elevatedBg: string
  let composerBg: string
  let popoverBg: string
  let panelBg: string
  let panelRailBg: string
  let viewpillTrackBg: string
  let cardFill: string
  let cardFillHover: string
  let docPreviewBg: string

  if (isDark) {
    const baseL = clamp(bgLch.L, 0.12, 0.26)
    const rawFrameL = baseL < 0.17 ? baseL : Math.max(0.11, baseL - 0.032 * stepScale)
    let surfaceL = Math.min(0.32, Math.max(rawFrameL + 0.044 * stepScale, baseL))
    let frameL = rawFrameL

    frameBg = oklchToHex({ L: frameL, C: frameC, H: surfaceHue })
    surfaceBg = oklchToHex({ L: surfaceL, C: cardC, H: surfaceHue })
    // Guarantee non-inverted dark elevation >= 1.055 while keeping surface dark (< 0.048 rel. lum.).
    while (getContrastRatio(frameBg, surfaceBg) < 1.055 && surfaceL < 0.335) {
      surfaceL = Math.min(0.335, surfaceL + 0.006)
      if (frameL > 0.105) frameL = Math.max(0.105, frameL - 0.003)
      frameBg = oklchToHex({ L: frameL, C: frameC, H: surfaceHue })
      surfaceBg = oklchToHex({ L: surfaceL, C: cardC, H: surfaceHue })
    }
    while (getRelativeLuminance(surfaceBg) >= 0.048 && surfaceL > 0.16) {
      surfaceL -= 0.006
      surfaceBg = oklchToHex({ L: surfaceL, C: cardC, H: surfaceHue })
    }

    const sidebarL = Math.min(surfaceL - 0.012, frameL + 0.012 * stepScale)
    const codeL = Math.max(0.105, surfaceL - 0.026 * stepScale)
    const codeHeaderL = Math.min(0.38, surfaceL + 0.018 * stepScale)
    const rowL = Math.min(0.40, surfaceL + 0.038 * stepScale)
    const elevatedL = Math.min(0.43, surfaceL + 0.056 * stepScale)
    const popoverL = Math.min(0.46, surfaceL + 0.070 * stepScale)
    const panelL = Math.max(frameL + 0.018, surfaceL - 0.010 * stepScale)
    const panelRailL = Math.max(frameL, panelL - 0.014 * stepScale)
    const trackL = Math.max(0.105, surfaceL - 0.022 * stepScale)

    sidebarBg = oklchToHex({ L: sidebarL, C: frameC, H: surfaceHue })
    codeblockBg = oklchToHex({ L: codeL, C: cardC * 0.85, H: surfaceHue })
    codeblockHeaderBg = oklchToHex({ L: codeHeaderL, C: raisedC * 0.8, H: surfaceHue })
    darkCardBg = oklchToHex({ L: rowL, C: raisedC, H: surfaceHue })
    rowSelectedBg = mixOklch(sidebarBg, seeds.foreground, 0.095)
    elevatedBg = oklchToHex({ L: elevatedL, C: raisedC, H: surfaceHue })
    composerBg = oklchToHex({ L: elevatedL, C: raisedC, H: surfaceHue })
    popoverBg = oklchToHex({ L: popoverL, C: raisedC * 0.9, H: surfaceHue })
    panelBg = oklchToHex({ L: panelL, C: cardC, H: surfaceHue })
    panelRailBg = oklchToHex({ L: panelRailL, C: frameC, H: surfaceHue })
    viewpillTrackBg = oklchToHex({ L: trackL, C: cardC * 0.85, H: surfaceHue })
    cardFill = darkCardBg
    cardFillHover = mixOklch(cardFill, seeds.foreground, 0.055)
    docPreviewBg = surfaceBg
  } else {
    const rawSurfaceL = Math.min(0.996, bgLch.L + (1 - bgLch.L) * 0.35)
    const surfaceL = Math.max(0.92, rawSurfaceL)
    let frameL = Math.max(0.84, surfaceL - (0.042 + 0.016 * contrastFactor))

    surfaceBg = oklchToHex({ L: surfaceL, C: cardC, H: surfaceHue })
    frameBg = oklchToHex({ L: frameL, C: frameC, H: surfaceHue })
    // Guarantee clean light outer-frame vs card separation >= 1.12.
    while (getContrastRatio(frameBg, surfaceBg) < 1.12 && frameL > 0.82) {
      frameL -= 0.005
      frameBg = oklchToHex({ L: frameL, C: frameC, H: surfaceHue })
    }

    const elevatedL = Math.min(1, surfaceL + 0.018)
    const rowL = Math.min(1, surfaceL + 0.014)
    const codeL = Math.max(0.88, surfaceL - 0.022 * stepScale)
    const codeHeaderL = Math.max(0.85, surfaceL - 0.044 * stepScale)
    const panelL = Math.max(frameL + 0.012, surfaceL - 0.014 * stepScale)
    const panelRailL = Math.max(frameL, surfaceL - 0.032 * stepScale)
    const trackL = Math.max(0.86, surfaceL - 0.036 * stepScale)
    const cardL = Math.max(frameL + 0.014, surfaceL - 0.012 * stepScale)
    const cardHoverL = Math.max(frameL + 0.006, surfaceL - 0.026 * stepScale)

    sidebarBg = frameBg
    codeblockBg = oklchToHex({ L: codeL, C: cardC * 0.95, H: surfaceHue })
    codeblockHeaderBg = oklchToHex({ L: codeHeaderL, C: frameC * 0.9, H: surfaceHue })
    darkCardBg = oklchToHex({ L: rowL, C: raisedC, H: surfaceHue })
    rowSelectedBg = mixOklch(sidebarBg, seeds.foreground, 0.075)
    elevatedBg = oklchToHex({ L: elevatedL, C: raisedC, H: surfaceHue })
    composerBg = oklchToHex({ L: elevatedL, C: raisedC, H: surfaceHue })
    popoverBg = oklchToHex({ L: elevatedL, C: raisedC * 0.85, H: surfaceHue })
    panelBg = oklchToHex({ L: panelL, C: cardC * 0.95, H: surfaceHue })
    panelRailBg = oklchToHex({ L: panelRailL, C: frameC * 0.95, H: surfaceHue })
    viewpillTrackBg = oklchToHex({ L: trackL, C: frameC * 0.9, H: surfaceHue })
    cardFill = oklchToHex({ L: cardL, C: cardC, H: surfaceHue })
    cardFillHover = oklchToHex({ L: cardHoverL, C: cardC, H: surfaceHue })
    docPreviewBg = panelRailBg
  }

  if (preview) {
    return {
      '--dsh-chrome-topbar-bg': seeds.overrides?.['--dsh-chrome-topbar-bg'] || frameBg,
      '--dsh-workspace-surface-bg': seeds.overrides?.['--dsh-workspace-surface-bg'] || surfaceBg,
      '--dsh-sidebar-row-selected-bg': seeds.overrides?.['--dsh-sidebar-row-selected-bg'] || rowSelectedBg,
    }
  }

  // Accent washes for bubbles and subtle semantic highlights (OKLCH-interpolated, never muddy).
  const wash = isDark ? 0.14 + contrastFactor * 0.08 : 0.09 + contrastFactor * 0.06
  const washStrong = isDark ? 0.24 + contrastFactor * 0.1 : 0.16 + contrastFactor * 0.08
  const accentWash = mixOklch(surfaceBg, seeds.accent, wash)
  const accentWashStrong = mixOklch(surfaceBg, seeds.accent, washStrong)

  // Raised compatibility layers aligned smoothly with the unified elevation ladder.
  const layer1 = surfaceBg
  const layer2 = isDark ? darkCardBg : panelBg
  const overlay = popoverBg

  // Perceptual typography ladder with WCAG contrast clamping.
  const secondaryForeground = ensureTextContrast(
    mixOklch(seeds.foreground, surfaceBg, 0.34 - contrastFactor * 0.12),
    surfaceBg,
    seeds.foreground,
    5.2,
  )
  const tertiaryForeground = ensureTextContrast(
    mixOklch(seeds.foreground, surfaceBg, 0.50 - contrastFactor * 0.12),
    surfaceBg,
    seeds.foreground,
    3.2,
  )
  const captionForeground = mixOklch(seeds.foreground, surfaceBg, 0.64 - contrastFactor * 0.1)

  // Temperature-matched hairline border ink (neutralized when foreground is highly saturated).
  const borderInkHex = oklchToHex({
    L: isDark ? 0.96 : 0.18,
    C: Math.min(fgLch.C, 0.015),
    H: tintedCanvas ? bgLch.H : fgLch.H,
  })
  const borderL1 = withAlpha(borderInkHex, isDark ? 0.055 + contrastFactor * 0.025 : 0.055 + contrastFactor * 0.03)
  const borderL2 = withAlpha(borderInkHex, isDark ? 0.095 + contrastFactor * 0.04 : 0.095 + contrastFactor * 0.045)
  const borderL3 = withAlpha(borderInkHex, isDark ? 0.145 + contrastFactor * 0.045 : 0.145 + contrastFactor * 0.045)
  const borderL4 = withAlpha(borderInkHex, isDark ? 0.20 + contrastFactor * 0.05 : 0.20 + contrastFactor * 0.05)
  const composerBorder = isDark ? borderL2 : borderL3
  const composerBorderHover = isDark ? borderL3 : withAlpha(borderInkHex, 0.175 + contrastFactor * 0.045)
  const composerBorderFocus = isDark ? borderL3 : borderL4

  const navActive = mixUntilContrast(
    surfaceBg,
    seeds.accent,
    wash,
    layer2,
    NAV_ITEM_ACTIVE_MIN_CONTRAST,
  )
  const navActiveAccent = mixUntilContrast(
    surfaceBg,
    seeds.accent,
    Math.max(washStrong, wash + 0.08),
    layer2,
    NAV_ITEM_ACTIVE_ACCENT_MIN_CONTRAST,
  )

  // Strictly achromatic high-contrast primary controls unless overridden by the family.
  const neutralControlFill = isDark ? '#f5f5f5' : '#0f1115'
  const neutralControlFg = isDark ? '#0f1115' : '#ffffff'
  const primaryHover = mixColors(neutralControlFill, neutralControlFg, isDark ? 0.14 : 0.16)
  const accentHover = oklchToHex({
    L: clamp(acLch.L + (isDark ? 0.065 : -0.065), 0.12, 0.92),
    C: acLch.C,
    H: acLch.H,
  })
  const readableLink = ensureAccentContrast(seeds.accent, surfaceBg, isDark, 4.5)
  const onPrimary = neutralControlFg
  const onAccent = pickReadableText(seeds.accent, [seeds.foreground, seeds.background, '#ffffff', '#0f1115'])
  const status = isDark ? STATUS_PALETTE.dark : STATUS_PALETTE.light

  // Shadow ink matches the family temperature (warm umber for warm papers, pure black in dark).
  const shadowRgb = isDark ? '0 0 0' : rgbTriplet(borderInkHex)
  const windowRing = withAlpha(borderInkHex, isDark ? 0.11 : 0.125)
  const frameRingHighlight = isDark
    ? withAlpha(borderInkHex, 0.055)
    : 'rgba(255, 255, 255, 0.88)'
  const tabDivider = withAlpha(borderInkHex, 0.145)
  const bubbleBorder = withAlpha(seeds.accent, isDark ? 0.24 : 0.16)
  const interactiveHover = withAlpha(borderInkHex, isDark ? 0.06 : 0.048)
  const interactiveActive = withAlpha(borderInkHex, isDark ? 0.105 : 0.085)

  const avatarEnd = oklchToHex({
    L: clamp(acLch.L + 0.09, 0.2, 0.86),
    C: Math.min(acLch.C * 1.05, 0.26),
    H: (acLch.H + 14) % 360,
  })

  const cardTileFill = isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.52)'
  const floatingFill = isDark ? cardFill : elevatedBg
  const floatingHover = mixOklch(floatingFill, seeds.foreground, isDark ? 0.065 : 0.045)
  const ghostActiveFill = isDark ? mixOklch(rowSelectedBg, seeds.foreground, 0.04) : panelRailBg
  const ghostActiveHover = mixOklch(ghostActiveFill, seeds.foreground, isDark ? 0.07 : 0.04)
  const ghostActiveBorder = withAlpha(borderInkHex, isDark ? 0.34 : 0.36)
  const hoverSolid = mixOklch(surfaceBg, seeds.foreground, isDark ? 0.075 : 0.052)
  const codeSegmentSelected = isDark ? cardFillHover : elevatedBg
  const codeSegmentUnselected = isDark ? surfaceBg : codeblockHeaderBg
  const hovercardBg = isDark
    ? popoverBg
    : oklchToHex({ L: 0.25, C: achromaticTheme ? 0 : Math.min(frameC, 0.015), H: surfaceHue })
  const tooltipBg = isDark
    ? elevatedBg
    : oklchToHex({ L: 0.24, C: achromaticTheme ? 0 : Math.min(frameC, 0.015), H: surfaceHue })
  const tooltipLabel = isDark ? seeds.foreground : '#ffffff'
  const dimmedForeground = mixOklch(seeds.foreground, surfaceBg, isDark ? 0.72 : 0.80)
  const primaryDimmedForeground = isDark ? mixOklch(seeds.foreground, surfaceBg, 0.10) : seeds.foreground
  const statusSuccessTertiary = mixOklch(surfaceBg, status.success, isDark ? 0.16 : 0.12)
  const statusWarnTertiary = mixOklch(surfaceBg, status.warning, isDark ? 0.16 : 0.12)
  const diffAddedBg = mixOklch(surfaceBg, status.success, isDark ? 0.15 : 0.11)
  const diffAddedGutter = mixOklch(surfaceBg, status.success, isDark ? 0.09 : 0.08)
  const diffDeletedBg = mixOklch(surfaceBg, status.destructive, isDark ? 0.15 : 0.11)
  const diffDeletedGutter = mixOklch(surfaceBg, status.destructive, isDark ? 0.09 : 0.08)
  const illustrationBg = isDark ? cardFill : panelBg
  const illustrationBacking = mixOklch(surfaceBg, borderInkHex, isDark ? 0.10 : 0.18)
  const illustrationSurface = mixOklch(surfaceBg, borderInkHex, isDark ? 0.15 : 0.06)
  const illustrationDetail = mixOklch(surfaceBg, borderInkHex, isDark ? 0.24 : 0.20)

  // Family-matched ambient fluid backdrop stops (`#dsh-gradient-canvas` reads these seven tokens).
  const frameLch = hexToOklch(frameBg)
  const surfaceLch = hexToOklch(surfaceBg)
  const gradientStart = isDark
    ? oklchToHex({ L: Math.max(0.11, frameLch.L), C: achromaticTheme ? 0 : Math.min(frameC * 1.15, 0.028), H: surfaceHue })
    : mixOklch(frameBg, seeds.accent, achromaticTheme ? 0 : 0.03)
  const gradientEnd = isDark
    ? oklchToHex({ L: Math.min(0.24, surfaceLch.L), C: achromaticTheme ? 0 : Math.min(frameC * 1.25, 0.032), H: (surfaceHue + 10) % 360 })
    : mixOklch(surfaceBg, frameBg, 0.55)
  const gradient1 = isDark
    ? oklchToHex({ L: clamp(acLch.L, 0.46, 0.70), C: achromaticTheme ? 0 : clamp(acLch.C * 0.95, 0.07, 0.21), H: acLch.H })
    : oklchToHex({ L: clamp(acLch.L + 0.06, 0.52, 0.76), C: achromaticTheme ? 0 : clamp(acLch.C * 0.9, 0.06, 0.19), H: acLch.H })
  const gradient2 = isDark
    ? oklchToHex({ L: clamp(acLch.L - 0.06, 0.42, 0.66), C: achromaticTheme ? 0 : clamp(acLch.C * 0.82, 0.06, 0.18), H: (acLch.H + 22) % 360 })
    : oklchToHex({ L: clamp(acLch.L + 0.14, 0.62, 0.84), C: achromaticTheme ? 0 : clamp(acLch.C * 0.78, 0.05, 0.16), H: (acLch.H + 22) % 360 })
  const gradient3 = isDark
    ? oklchToHex({ L: clamp(acLch.L - 0.12, 0.36, 0.60), C: achromaticTheme ? 0 : clamp(acLch.C * 0.85, 0.06, 0.18), H: (acLch.H + 342) % 360 })
    : oklchToHex({ L: clamp(acLch.L + 0.10, 0.58, 0.80), C: achromaticTheme ? 0 : clamp(acLch.C * 0.82, 0.05, 0.17), H: (acLch.H + 342) % 360 })
  const gradient4 = isDark
    ? oklchToHex({ L: clamp(acLch.L - 0.16, 0.32, 0.56), C: achromaticTheme ? 0 : clamp(acLch.C * 0.72, 0.05, 0.16), H: (surfaceHue + 18) % 360 })
    : oklchToHex({ L: clamp(acLch.L + 0.18, 0.68, 0.88), C: achromaticTheme ? 0 : clamp(Math.max(acLch.C * 0.6, frameC * 3), 0.04, 0.14), H: (surfaceHue + 12) % 360 })
  const gradient5 = isDark
    ? oklchToHex({ L: clamp(acLch.L + 0.04, 0.48, 0.74), C: achromaticTheme ? 0 : clamp(acLch.C * 0.92, 0.06, 0.20), H: (acLch.H + 348) % 360 })
    : oklchToHex({ L: clamp(acLch.L + 0.02, 0.48, 0.72), C: achromaticTheme ? 0 : clamp(acLch.C * 0.95, 0.06, 0.20), H: (acLch.H + 350) % 360 })

  const tokens: ThemeTokens = {
    // Core alias & surface palette
    '--dsw-alias-bg-base': seeds.background,
    '--dsw-alias-bg-layer-1': layer1,
    '--dsw-alias-bg-layer-2': layer2,
    '--dsw-alias-bg-layer-3': popoverBg,
    '--dsw-alias-bg-overlay': overlay,
    '--dsw-alias-bg-module-platform': panelBg,
    '--dsw-alias-bg-multi-select': panelBg,
    '--dsw-alias-bg-document-preview': docPreviewBg,
    '--dsw-alias-bg-document-selection': withAlpha(seeds.accent, 0.36),
    '--dsw-alias-label-document-preview': secondaryForeground,
    '--dsw-alias-bg-skeleton': withAlpha(borderInkHex, isDark ? 0.08 : 0.05),
    '--dsw-alias-phone-drawer-canvas': isDark ? sidebarBg : surfaceBg,
    '--dsw-alias-card-fill': cardFill,
    '--dsw-alias-card-fill-hover': cardFillHover,
    '--dsw-alias-card-tile-fill': cardTileFill,
    '--dsw-alias-settings-card-fill': isDark ? rowSelectedBg : elevatedBg,
    '--dsw-alias-button-contrast-fill': secondaryForeground,
    '--dsw-alias-button-elevated-fill': isDark ? elevatedBg : surfaceBg,
    '--dsw-alias-button-floating-fill': floatingFill,
    '--dsw-alias-button-floating-hover': floatingHover,
    '--dsw-alias-button-ghost-active-border': ghostActiveBorder,
    '--dsw-alias-button-ghost-active-fill': ghostActiveFill,
    '--dsw-alias-button-ghost-active-hover': ghostActiveHover,
    '--dsw-alias-button-primary-dimmed': mixOklch(surfaceBg, neutralControlFill, 0.16),
    '--dsw-alias-markdown-citation': isDark ? cardFillHover : ghostActiveFill,
    '--dsw-alias-markdown-code-block': codeblockBg,
    '--dsw-alias-markdown-code-block-banner': codeblockHeaderBg,
    '--dsw-alias-markdown-code-segment-selected': codeSegmentSelected,
    '--dsw-alias-markdown-code-segment-unselected': codeSegmentUnselected,
    '--dsw-alias-markdown-inline-code': withAlpha(borderInkHex, isDark ? 0.08 : 0.055),
    '--dsw-alias-markdown-placeholder': panelBg,
    '--dsw-alias-markdown-tag': isDark ? cardFill : codeblockHeaderBg,
    '--dsw-alias-terminal-pane': codeblockBg,
    '--dsw-alias-turn-trigger-bg': isDark ? interactiveHover : codeblockBg,
    '--dsw-alias-turn-trigger-bg-hover': isDark ? interactiveActive : interactiveHover,

    // Typography & contrast
    '--dsw-alias-label-primary': seeds.foreground,
    '--dsw-alias-label-secondary': secondaryForeground,
    '--dsw-alias-label-tertiary': tertiaryForeground,
    '--dsw-alias-label-caption': captionForeground,
    '--dsw-alias-label-dimmed': dimmedForeground,
    '--dsw-alias-label-primary-dimmed': primaryDimmedForeground,
    '--dsw-alias-label-primary-foreground': onPrimary,
    '--dsw-alias-label-primary-inverted': onPrimary,
    '--dsw-alias-label-primary-bluish': seeds.foreground,
    '--dsw-alias-label-shimmer': withAlpha(seeds.foreground, isDark ? 0.45 : 0.30),
    '--dsw-alias-menu-icon': secondaryForeground,
    '--dsw-alias-link': readableLink,

    // Brand & interactive actions
    '--dsw-alias-brand-primary': seeds.accent,
    '--dsw-alias-brand-primary-invert': onAccent,
    '--dsw-alias-brand-text': readableLink,
    '--dsw-alias-brand-primary-new-colorprimary-new-color': seeds.accent,
    '--dsw-alias-button-primary-fill': neutralControlFill,
    '--dsw-alias-button-primary-hover': primaryHover,
    '--dsw-alias-switch-thumb': isDark ? tertiaryForeground : '#ffffff',
    '--dsw-alias-switch-track-checked': neutralControlFill,
    '--dsw-alias-switch-thumb-checked': neutralControlFg,
    '--dsw-alias-button-info-fill': seeds.accent,
    '--dsw-alias-button-info-hover': accentHover,
    '--dsw-alias-state-business-primary': seeds.accent,
    '--dsw-alias-state-business-tertiary': accentWash,
    '--dsw-alias-interactive-bg-hover': interactiveHover,
    '--dsw-alias-interactive-bg-hover-solid': hoverSolid,
    '--dsw-alias-interactive-bg-active': interactiveActive,
    '--dsw-alias-interactive-bg-hover-accent': withAlpha(seeds.accent, isDark ? 0.22 : 0.14),

    // Borders & semantic status
    '--dsw-alias-border-l1': borderL1,
    '--dsw-alias-border-l2': borderL2,
    '--dsw-alias-border-l2-darkmode-thin': isDark ? withAlpha(borderInkHex, 0.06 + contrastFactor * 0.02) : borderL2,
    '--dsw-alias-border-l3': borderL3,
    '--dsw-alias-border-l4': borderL4,
    '--dsw-alias-border-selected': withAlpha(borderInkHex, 0.42),
    '--dsw-alias-state-error-primary': status.destructive,
    '--dsw-alias-state-success-primary': status.success,
    '--dsw-alias-state-success-tertiary': statusSuccessTertiary,
    '--dsw-alias-state-warn-primary': status.warning,
    '--dsw-alias-state-warn-tertiary': statusWarnTertiary,
    '--dsw-alias-file-diff-added-bg': diffAddedBg,
    '--dsw-alias-file-diff-added-gutter': diffAddedGutter,
    '--dsw-alias-file-diff-added-marker': status.success,
    '--dsw-alias-file-diff-deleted-bg': diffDeletedBg,
    '--dsw-alias-file-diff-deleted-gutter': diffDeletedGutter,
    '--dsw-alias-file-diff-deleted-marker': status.destructive,
    '--dsw-alias-trajectory-accent': readableLink,

    // Overlays, hovercards, tooltips, toasts, and illustrations
    '--dsw-alias-hovercard-bg': hovercardBg,
    '--dsw-alias-hovercard-label-primary': '#ffffff',
    '--dsw-alias-hovercard-label-secondary': mixOklch('#ffffff', hovercardBg, 0.26),
    '--dsw-alias-hovercard-label-tertiary': mixOklch('#ffffff', hovercardBg, 0.44),
    '--dsw-alias-tooltip-bg': tooltipBg,
    '--dsw-alias-tooltip-label': tooltipLabel,
    '--dsw-alias-tooltip-key-bg': 'rgba(255, 255, 255, 0.16)',
    '--dsw-alias-toast-bg': tooltipBg,
    '--dsw-alias-toast-label': tooltipLabel,
    '--dsw-alias-toast-action': readableLink,
    '--dsw-alias-menu-group-header-fill': withAlpha(popoverBg, 0.94),
    '--dsw-alias-illustration-background': illustrationBg,
    '--dsw-alias-illustration-backing': illustrationBacking,
    '--dsw-alias-illustration-surface': illustrationSurface,
    '--dsw-alias-illustration-detail': illustrationDetail,
    '--dsw-alias-illustration-inset': isDark ? illustrationBacking : illustrationSurface,
    '--dsw-alias-illustration-shadow': isDark ? illustrationBacking : illustrationSurface,

    // Specific legacy consumers aligned with the unified ladder
    '--dsw-specific-bubble': accentWash,
    '--dsw-specific-bubble-highlight': accentWashStrong,
    '--dsw-specific-sidebar-fill': sidebarBg,
    '--dsw-specific-sidebar-nav-item-active': navActive,
    '--dsw-specific-sidebar-nav-item-active-accent': navActiveAccent,
    '--dsw-specific-input-major': composerBg,
    '--dsw-specific-login-input': codeblockBg,
    '--dsw-specific-selector': panelBg,
    '--dsw-specific-tip': panelBg,
    '--dsw-specific-gradient-start': gradientStart,
    '--dsw-specific-gradient-end': gradientEnd,
    '--dsw-specific-gradient-1': gradient1,
    '--dsw-specific-gradient-2': gradient2,
    '--dsw-specific-gradient-3': gradient3,
    '--dsw-specific-gradient-4': gradient4,
    '--dsw-specific-gradient-5': gradient5,

    // Direct desktop shell semantic tokens (single source of truth)
    '--dsh-shadow-rgb': shadowRgb,
    '--dsh-window-ring': windowRing,
    '--dsh-frame-ring-highlight': frameRingHighlight,
    '--dsh-chrome-topbar-bg': frameBg,
    '--dsh-chrome-topbar-pattern': 'none',
    '--dsh-dock-tab-active-shadow': isDark
      ? '0 1px 2px rgb(0 0 0 / 0.12)'
      : `0 1px 3px rgb(${shadowRgb} / 0.05), 0 0.5px 1px rgb(${shadowRgb} / 0.03)`,
    '--dsh-chrome-tab-divider': tabDivider,

    '--dsh-sidebar-bg': sidebarBg,
    '--dsh-sidebar-row-selected-bg': rowSelectedBg,
    '--dsh-sidebar-row-selected-border': 'transparent',
    '--dsh-sidebar-row-selected-shadow': 'none',

    '--dsh-workspace-surface-bg': surfaceBg,
    '--dsh-workspace-surface-shadow': 'none',
    '--dsh-viewpill-track-bg': viewpillTrackBg,
    '--dsh-viewpill-active-bg': elevatedBg,
    '--dsh-viewpill-active-shadow': isDark
      ? '0 1px 2px rgb(0 0 0 / 0.12)'
      : `0 1px 2px rgb(${shadowRgb} / 0.06)`,

    '--dsh-bubble-user-bg': accentWash,
    '--dsh-bubble-user-border': bubbleBorder,
    '--dsh-composer-bg': composerBg,
    '--dsh-composer-border': composerBorder,
    '--dsh-composer-border-hover': composerBorderFocus,
    '--dsh-composer-shadow': isDark
      ? `0 0 0 0.5px ${composerBorder}, 0 1px 3px -1px rgb(0 0 0 / 0.22), 0 4px 16px -2px rgb(0 0 0 / 0.28), 0 12px 30px -12px rgb(0 0 0 / 0)`
      : `0 0 0 1px ${composerBorder}, 0 1px 2px -0.5px rgb(${shadowRgb} / 0.045), 0 3px 12px -4px rgb(${shadowRgb} / 0.06), 0 10px 24px -12px rgb(${shadowRgb} / 0)`,
    '--dsh-composer-inner-light': isDark
      ? `inset 0 1px 0 ${frameRingHighlight}, inset 0 0 12px 1px rgba(255, 255, 255, 0.25)`
      : 'inset 0 0 12px 1px rgba(255, 255, 255, 0.28)',
    '--dsh-composer-hover-shadow': isDark
      ? `0 0 0 0.5px ${composerBorderHover}, 0 3px 7px -2px rgb(0 0 0 / 0.28), 0 10px 24px -6px rgb(0 0 0 / 0.38), 0 16px 38px -14px rgb(0 0 0 / 0.20)`
      : `0 0 0 1px ${composerBorderHover}, 0 2px 5px -1px rgb(${shadowRgb} / 0.055), 0 7px 18px -4px rgb(${shadowRgb} / 0.08), 0 14px 30px -12px rgb(${shadowRgb} / 0.045)`,
    '--dsh-composer-hover-inner-light': isDark
      ? 'inset 0 1px 0 rgba(255, 255, 255, 0.09), inset 0 0 12px 1px rgba(255, 255, 255, 0.28)'
      : 'inset 0 0 12px 1px rgba(255, 255, 255, 0.34)',
    '--dsh-composer-focus-shadow': isDark
      ? `0 0 0 1px ${composerBorderFocus}, 0 4px 10px -2px rgb(0 0 0 / 0.34), 0 14px 32px -8px rgb(0 0 0 / 0.48), 0 22px 48px -14px rgb(0 0 0 / 0.38)`
      : `0 0 0 1px ${composerBorderFocus}, 0 3px 8px -2px rgb(${shadowRgb} / 0.065), 0 12px 26px -6px rgb(${shadowRgb} / 0.095), 0 22px 46px -12px rgb(${shadowRgb} / 0.085)`,
    '--dsh-composer-focus-inner-light': isDark
      ? 'inset 0 1px 0 rgba(255, 255, 255, 0.13), inset 0 0 12px 1px rgba(255, 255, 255, 0.30)'
      : 'inset 0 0 12px 1px rgba(255, 255, 255, 0.40)',
    '--dsh-codeblock-bg': codeblockBg,
    '--dsh-codeblock-header-bg': codeblockHeaderBg,

    '--dsh-panel-bg': panelBg,
    '--dsh-panel-rail-bg': panelRailBg,
    '--dsh-panel-card-bg': isDark ? darkCardBg : elevatedBg,
    '--dsh-panel-elevated-bg': popoverBg,
    '--dsh-panel-elevated-surface-bg': popoverBg,

    '--dsh-accent-soft': withAlpha(seeds.accent, isDark ? 0.15 : 0.10),
    '--dsh-accent-ring': withAlpha(seeds.accent, isDark ? 0.30 : 0.22),
    '--dsh-send-bg': seeds.accent,
    '--dsh-send-hover-bg': accentHover,
    '--dsh-send-fg': onAccent,
    '--dsh-avatar-bg': `linear-gradient(135deg, ${seeds.accent} 0%, ${avatarEnd} 100%)`,
    '--dsh-avatar-fg': onAccent,
    '--dsh-plugin-icon-bg': withAlpha(seeds.accent, isDark ? 0.15 : 0.10),
    '--dsh-plugin-icon-fg': readableLink,
    '--dsh-popover-shadow': isDark
      ? '0 16px 40px rgb(0 0 0 / 0.54), 0 2px 10px rgb(0 0 0 / 0.30)'
      : `0 12px 32px rgb(${shadowRgb} / 0.12), 0 2px 8px rgb(${shadowRgb} / 0.06)`,
    '--dsh-modal-shadow': isDark
      ? '0 28px 72px rgb(0 0 0 / 0.64), 0 4px 16px rgb(0 0 0 / 0.36)'
      : `0 24px 64px rgb(${shadowRgb} / 0.20), 0 4px 16px rgb(${shadowRgb} / 0.08)`,
  }

  if (seeds.overrides) {
    for (const [name, value] of Object.entries(seeds.overrides)) {
      if (value) tokens[name] = value
    }
  }
  // Active session tabs share the workspace surface background, including imported palette overrides.
  tokens['--dsh-chrome-tab-active-bg'] = tokens['--dsh-workspace-surface-bg'] ?? surfaceBg
  tokens['--dsh-chrome-tab-active-shadow'] = 'inset 0 0 0 0.5px var(--dsh-workspace-surface-border, var(--dsw-alias-border-l1))'
  return tokens
}

/**
 * WCAG contrast ratio of two hex colors (8-digit hex drops alpha).
 * @param left - one color.
 * @param right - the other color.
 * @returns the ratio, 1–21.
 */
export function contrastRatio(left: string, right: string): number {
  return getContrastRatio(left, right)
}

/**
 * Mix `tint` into `base` in OKLCH from `startRatio` until contrast against
 * `against` meets `minContrast`, or the mix is fully `tint`.
 */
function mixUntilContrast(
  base: string,
  tint: string,
  startRatio: number,
  against: string,
  minContrast: number,
): string {
  let amount = clamp(startRatio, 0, 1)
  let color = mixOklch(base, tint, amount)
  while (getContrastRatio(color, against) < minContrast && amount < 1) {
    amount = Math.min(1, amount + 0.04)
    color = mixOklch(base, tint, amount)
  }
  return color
}

/**
 * Nudge a muted foreground color toward the full foreground ink until it meets
 * `minContrast` against `surface`.
 */
function ensureTextContrast(
  candidate: string,
  surface: string,
  fullInk: string,
  minContrast: number,
): string {
  if (getContrastRatio(candidate, surface) >= minContrast) return candidate
  let t = 0.1
  let color = candidate
  while (t <= 1) {
    color = mixOklch(candidate, fullInk, t)
    if (getContrastRatio(color, surface) >= minContrast) return color
    t += 0.1
  }
  return fullInk
}

/**
 * Adjust an accent color's OKLCH lightness (preserving hue) so links/icons stay
 * legible against `surface`.
 */
function ensureAccentContrast(
  accent: string,
  surface: string,
  isDark: boolean,
  minContrast: number,
): string {
  if (getContrastRatio(accent, surface) >= minContrast) return accent
  const lch = hexToOklch(accent)
  let L = lch.L
  const step = isDark ? 0.035 : -0.035
  let color = accent
  for (let i = 0; i < 16; i += 1) {
    L = clamp(L + step, 0.18, 0.92)
    color = oklchToHex({ L, C: lch.C, H: lch.H })
    if (getContrastRatio(color, surface) >= minContrast) return color
  }
  return color
}

/**
 * Sort candidates by WCAG contrast against `background` and pick the winner.
 * @param background - surface the text sits on.
 * @param candidates - candidate text colors.
 * @returns the most readable candidate.
 */
export function pickReadableText(background: string, candidates: readonly string[]): string {
  return candidates.toSorted(
    (left, right) => getContrastRatio(background, right) - getContrastRatio(background, left),
  )[0] ?? candidates[0] as string
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function parseHexColor(hex: string): Rgb {
  const normalized = hex.replace('#', '')
  const expanded = normalized.length === 8 ? normalized.slice(0, 6) : normalized
  return {
    r: Number.parseInt(expanded.slice(0, 2), 16),
    g: Number.parseInt(expanded.slice(2, 4), 16),
    b: Number.parseInt(expanded.slice(4, 6), 16),
  }
}

function toHexColor({ r, g, b }: Rgb): string {
  const channel = (value: number) => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, '0')
  return `#${channel(r)}${channel(g)}${channel(b)}`
}

function rgbTriplet(hex: string): string {
  const { r, g, b } = parseHexColor(hex)
  return `${r} ${g} ${b}`
}

function mixColors(left: string, right: string, ratio: number): string {
  const from = parseHexColor(left)
  const to = parseHexColor(right)
  const amount = clamp(ratio, 0, 1)
  return toHexColor({
    r: from.r + (to.r - from.r) * amount,
    g: from.g + (to.g - from.g) * amount,
    b: from.b + (to.b - from.b) * amount,
  })
}

function withAlpha(color: string, alpha: number): string {
  const { r, g, b } = parseHexColor(color)
  return `rgb(${r} ${g} ${b} / ${clamp(alpha, 0, 1).toFixed(3)})`
}

// ---------------------------------------------------------------------------
// Zero-dependency sRGB <-> OKLab <-> OKLCH color math (Björn Ottosson)
// ---------------------------------------------------------------------------

function srgbChannelToLinear(channel255: number): number {
  const c = clamp(channel255 / 255, 0, 1)
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearChannelToSrgb255(linear: number): number {
  const c = clamp(linear, 0, 1)
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055
  return Math.round(clamp(s, 0, 1) * 255)
}

function hexToOklab(hex: string): { L: number; a: number; b: number } {
  const { r, g, b } = parseHexColor(hex)
  const lr = srgbChannelToLinear(r)
  const lg = srgbChannelToLinear(g)
  const lb = srgbChannelToLinear(b)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  }
}

function hexToOklch(hex: string): Oklch {
  const { L, a, b } = hexToOklab(hex)
  const C = Math.hypot(a, b)
  const H = C < 1e-6 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360
  return { L, C, H }
}

function oklabToLinearRgb(L: number, a: number, b: number): { r: number; g: number; b: number } {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b
  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_
  return {
    r: +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  }
}

function inSrgbGamut(rgb: { r: number; g: number; b: number }): boolean {
  const eps = 1e-4
  return rgb.r >= -eps && rgb.r <= 1 + eps
    && rgb.g >= -eps && rgb.g <= 1 + eps
    && rgb.b >= -eps && rgb.b <= 1 + eps
}

function oklchToHex({ L, C, H }: Oklch): string {
  const clampedL = clamp(L, 0, 1)
  if (clampedL <= 0.0005) return '#000000'
  if (clampedL >= 0.9995) return '#ffffff'
  const rad = (H * Math.PI) / 180
  const cosH = Math.cos(rad)
  const sinH = Math.sin(rad)
  const safeC = Math.max(0, C)
  let rgb = oklabToLinearRgb(clampedL, safeC * cosH, safeC * sinH)
  if (!inSrgbGamut(rgb)) {
    // Chroma bisection preserves exact OKLCH lightness and hue while mapping cleanly into sRGB.
    let lo = 0
    let hi = safeC
    for (let i = 0; i < 16; i += 1) {
      const mid = (lo + hi) * 0.5
      const probe = oklabToLinearRgb(clampedL, mid * cosH, mid * sinH)
      if (inSrgbGamut(probe)) {
        lo = mid
        rgb = probe
      } else {
        hi = mid
      }
    }
    rgb = oklabToLinearRgb(clampedL, lo * cosH, lo * sinH)
  }
  return toHexColor({
    r: linearChannelToSrgb255(rgb.r),
    g: linearChannelToSrgb255(rgb.g),
    b: linearChannelToSrgb255(rgb.b),
  })
}

function mixOklch(leftHex: string, rightHex: string, ratio: number): string {
  const t = clamp(ratio, 0, 1)
  const a = hexToOklab(leftHex)
  const b = hexToOklab(rightHex)
  const L = a.L + (b.L - a.L) * t
  const oa = a.a + (b.a - a.a) * t
  const ob = a.b + (b.b - a.b) * t
  const C = Math.hypot(oa, ob)
  const H = C < 1e-6 ? 0 : ((Math.atan2(ob, oa) * 180) / Math.PI + 360) % 360
  return oklchToHex({ L, C, H })
}

function transformGammaChannel(channel: number): number {
  const normalized = channel / 255
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
}

function getRelativeLuminance(color: string): number {
  const { r, g, b } = parseHexColor(color)
  return 0.2126 * transformGammaChannel(r) + 0.7152 * transformGammaChannel(g) + 0.0722 * transformGammaChannel(b)
}

function getContrastRatio(left: string, right: string): number {
  const leftLuminance = getRelativeLuminance(left)
  const rightLuminance = getRelativeLuminance(right)
  const lighter = Math.max(leftLuminance, rightLuminance)
  const darker = Math.min(leftLuminance, rightLuminance)
  return (lighter + 0.05) / (darker + 0.05)
}
