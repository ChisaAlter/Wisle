/**
 * Unified optical material engine (deep module).
 *
 * Single source of truth converting the full 0–100 glass slider, backdrop mode
 * (`solid | gradient | wallpaper | acrylic | crystal`), palette half, and skin
 * into coherent L0–L3 translucency tokens and blur filters without CSS-layer
 * overrides or `body > div` hacks.
 */

import type { ThemeSkinId, ThemeTokens } from './theme-family.ts'

/** Canonical backdrop material modes projected onto `html[data-dsh-backdrop]`. */
export type OpticalBackdropMode = 'solid' | 'gradient' | 'wallpaper' | 'acrylic' | 'crystal'

/** Inputs that determine the live optical material layer. */
export interface OpticalMaterialInput {
  /** Resolved backdrop mode (`solid | gradient | wallpaper | acrylic | crystal`). */
  readonly backdrop: OpticalBackdropMode
  /** Active palette half. */
  readonly mode: 'light' | 'dark'
  /** Active presentation skin (`default | codex | claude`). */
  readonly skin?: ThemeSkinId
  /** User glass opacity slider across the full 0–100 range. */
  readonly glassOpacity: number
  /** Independent terminal pane solidity (0–100, defaults to 75). */
  readonly terminalOpacity?: number
  /** Minimal mode forces 100% opaque surfaces and disables all filters. */
  readonly minimal?: boolean
  /** Transparent theme flag (full see-through chrome while wallpaper is live). */
  readonly transparent?: boolean
  /** Integrated or software GPU hint that scales down blur passes. */
  readonly lowPowerGpu?: boolean
  /** Solid semantic tokens of the active theme family (empty for DeepSeek CSS default). */
  readonly baseTokens?: ThemeTokens
}

/** Numeric L0–L3 optical metrics computed from {@link OpticalMaterialInput}. */
export interface OpticalMaterialMetrics {
  /** True for minimal mode or flat-chrome skins (Codex). */
  readonly flatChrome: boolean
  /** Effective solidity percentage (0–100). */
  readonly effectiveSolidity: number
  /** L0 outer window chrome tint opacity (0–100). */
  readonly l0TintPercent: number
  /** L1 active topbar tab fill opacity (0–100). */
  readonly l1TabAlpha: number
  /** L1 selected sidebar row fill opacity (0–100). */
  readonly l1RowAlpha: number
  /** L2 main workspace reading card fill opacity (0–100). */
  readonly l2SurfaceAlpha: number
  /** L3 composer card fill opacity (0–100). */
  readonly l3ComposerAlpha: number
  /** L3 elevated menu / popover fill opacity (0–100). */
  readonly l3MenuAlpha: number
  /** L3 secondary panel canvas fill opacity (0–100). */
  readonly l3PanelAlpha: number
  /** L3 secondary panel card fill opacity (0–100). */
  readonly l3PanelCardAlpha: number
  /** L3 modal settings panel canvas fill opacity (0–100). */
  readonly l3ModalPanelAlpha: number
  /** Independent terminal pane opacity (0–100). */
  readonly terminalAlpha: number
  /** Backdrop filter for the floating composer card (`none` when opaque or solid). */
  readonly composerBackdropFilter: string
  /** Backdrop filter for modal dialogs (`none` when opaque or solid). */
  readonly modalBackdropFilter: string
  /** Whether L2 translucency is deep enough to enable subtle legibility text-shadow. */
  readonly highTranslucency: boolean
}

/**
 * Authoritative solid surface fallbacks for the CSS-backed DeepSeek default family
 * (kept in exact lockstep with `design-platform.css`).
 */
export const DEEPSEEK_SOLID_SURFACES = Object.freeze({
  light: Object.freeze({
    '--dsw-alias-bg-base': '#ffffff',
    '--dsw-alias-bg-layer-1': '#ffffff',
    '--dsw-alias-bg-layer-2': '#f8f9fb',
    '--dsw-alias-bg-layer-3': '#ffffff',
    '--dsw-alias-bg-module-platform': '#f4f6f9',
    '--dsw-alias-bg-multi-select': '#f4f6f9',
    '--dsw-alias-bg-document-preview': '#ebeef2',
    '--dsw-alias-phone-drawer-canvas': '#ffffff',
    '--dsw-specific-sidebar-fill': '#f0f2f5',
    '--dsw-alias-card-fill': '#fafafa',
    '--dsw-alias-card-fill-hover': '#f5f5f5',
    '--dsw-alias-settings-card-fill': '#ffffff',
    '--dsw-alias-button-elevated-fill': '#ffffff',
    '--dsw-alias-button-floating-fill': '#ffffff',
    '--dsw-alias-button-floating-hover': '#eff1f5',
    '--dsw-alias-button-ghost-active-fill': '#ebeef2',
    '--dsw-alias-button-ghost-active-hover': '#e9ecf2',
    '--dsw-alias-interactive-bg-hover-solid': '#eff1f5',
    '--dsw-alias-markdown-code-block': '#f7f8fa',
    '--dsw-alias-markdown-code-block-banner': '#eff1f5',
    '--dsw-alias-markdown-code-segment-selected': '#ffffff',
    '--dsw-alias-markdown-code-segment-unselected': '#eff1f5',
    '--dsw-alias-markdown-citation': '#ebeef2',
    '--dsw-alias-markdown-placeholder': '#f4f6f9',
    '--dsw-alias-markdown-tag': '#eff1f5',
    '--dsh-codeblock-bg': '#f7f8fa',
    '--dsh-codeblock-header-bg': '#eff1f5',
    '--dsh-viewpill-track-bg': '#eef0f4',
    '--dsh-viewpill-active-bg': '#ffffff',
    '--dsw-specific-sidebar-nav-item-active': '#ebeef2',
    '--dsw-specific-sidebar-nav-item-active-accent': '#e4edfd',
    '--dsw-specific-selector': '#f4f6f9',
    '--dsw-specific-tip': '#f4f6f9',
    '--dsw-specific-input-major': '#ffffff',
    '--dsw-specific-login-input': '#f7f8fa',
    '--dsw-specific-bubble': '#eef4ff',
    '--dsw-specific-bubble-highlight': '#d3e2ff',
    '--dsh-bubble-user-bg': '#eef4ff',
    '--dsw-alias-turn-trigger-bg': '#f7f8fa',
    '--dsw-alias-hovercard-bg': '#22252d',
    '--dsw-alias-tooltip-bg': '#1e2128',
    '--dsw-alias-toast-bg': '#1e2128',
    '--dsw-alias-menu-group-header-fill': '#f8f9fa',
    '--dsw-alias-file-diff-added-bg': '#e6f4e7',
    '--dsw-alias-file-diff-added-gutter': '#edf7ed',
    '--dsw-alias-file-diff-deleted-bg': '#fce6e2',
    '--dsw-alias-file-diff-deleted-gutter': '#fdece9',
    '--dsw-alias-state-success-tertiary': '#e6faed',
    '--dsw-alias-state-warn-tertiary': '#fef5e7',
    '--dsw-alias-illustration-background': '#f5f7fa',
    '--dsh-chrome-topbar-bg': '#f0f2f5',
    '--dsh-sidebar-bg': '#f0f2f5',
    '--dsh-chrome-tab-active-bg': '#ffffff',
    '--dsh-sidebar-row-selected-bg': '#ffffff',
    '--dsh-workspace-surface-bg': '#ffffff',
    '--dsh-composer-bg': '#ffffff',
    '--dsh-panel-bg': '#f8f9fb',
    '--dsh-panel-rail-bg': '#f1f3f6',
    '--dsh-panel-subtle-bg': '#f4f6f9',
    '--dsh-panel-card-bg': '#ffffff',
    '--dsh-panel-elevated-bg': '#ffffff',
    '--dsh-panel-elevated-surface-bg': '#ffffff',
  }),
  dark: Object.freeze({
    '--dsw-alias-bg-base': '#181a1f',
    '--dsw-alias-bg-layer-1': '#181a1f',
    '--dsw-alias-bg-layer-2': '#1f2229',
    '--dsw-alias-bg-layer-3': '#22252d',
    '--dsw-alias-bg-module-platform': '#1c1f26',
    '--dsw-alias-bg-multi-select': '#1f2229',
    '--dsw-alias-bg-document-preview': '#181a1f',
    '--dsw-alias-phone-drawer-canvas': '#111215',
    '--dsw-specific-sidebar-fill': '#111215',
    '--dsw-alias-card-fill': '#1f2229',
    '--dsw-alias-card-fill-hover': '#262a33',
    '--dsw-alias-settings-card-fill': '#1f2229',
    '--dsw-alias-button-elevated-fill': '#22252d',
    '--dsw-alias-button-floating-fill': '#1f2229',
    '--dsw-alias-button-floating-hover': '#272b34',
    '--dsw-alias-button-ghost-active-fill': '#272b34',
    '--dsw-alias-button-ghost-active-hover': '#313642',
    '--dsw-alias-interactive-bg-hover-solid': '#262a33',
    '--dsw-alias-markdown-code-block': '#13151a',
    '--dsw-alias-markdown-code-block-banner': '#1c1f26',
    '--dsw-alias-markdown-code-segment-selected': '#262a33',
    '--dsw-alias-markdown-code-segment-unselected': '#181a1f',
    '--dsw-alias-markdown-citation': '#262a33',
    '--dsw-alias-markdown-placeholder': '#1f2229',
    '--dsw-alias-markdown-tag': '#1f2229',
    '--dsh-codeblock-bg': '#13151a',
    '--dsh-codeblock-header-bg': '#1c1f26',
    '--dsh-viewpill-track-bg': '#13151a',
    '--dsh-viewpill-active-bg': '#22252d',
    '--dsw-specific-sidebar-nav-item-active': '#252932',
    '--dsw-specific-sidebar-nav-item-active-accent': '#1d273a',
    '--dsw-specific-selector': '#1f2229',
    '--dsw-specific-tip': '#1f2229',
    '--dsw-specific-input-major': '#22252d',
    '--dsw-specific-login-input': '#13151a',
    '--dsw-specific-bubble': '#1d273a',
    '--dsw-specific-bubble-highlight': '#26354f',
    '--dsh-bubble-user-bg': '#1d273a',
    '--dsw-alias-turn-trigger-bg': '#1f2229',
    '--dsw-alias-hovercard-bg': '#22252d',
    '--dsw-alias-tooltip-bg': '#272b34',
    '--dsw-alias-toast-bg': '#272b34',
    '--dsw-alias-menu-group-header-fill': '#252831',
    '--dsw-alias-file-diff-added-bg': '#1f3124',
    '--dsw-alias-file-diff-added-gutter': '#132016',
    '--dsw-alias-file-diff-deleted-bg': '#3c1f1b',
    '--dsw-alias-file-diff-deleted-gutter': '#28130e',
    '--dsw-alias-state-success-tertiary': '#233c2c',
    '--dsw-alias-state-warn-tertiary': '#27241f',
    '--dsw-alias-illustration-background': '#1f2229',
    '--dsh-chrome-topbar-bg': '#111215',
    '--dsh-sidebar-bg': '#111215',
    '--dsh-chrome-tab-active-bg': '#181a1f',
    '--dsh-sidebar-row-selected-bg': '#1f2229',
    '--dsh-workspace-surface-bg': '#181a1f',
    '--dsh-composer-bg': '#22252d',
    '--dsh-panel-bg': '#16181d',
    '--dsh-panel-rail-bg': '#13151a',
    '--dsh-panel-subtle-bg': '#1c1f26',
    '--dsh-panel-card-bg': '#1f2229',
    '--dsh-panel-elevated-bg': '#252831',
    '--dsh-panel-elevated-surface-bg': '#252831',
  }),
})

type SolidSurfaceKey = keyof typeof DEEPSEEK_SOLID_SURFACES.light

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max
  return Math.min(max, Math.max(min, Math.round(value)))
}

function isAlphaColor(value: string | undefined): boolean {
  if (!value || value.length === 0) return false
  return value.includes('color-mix') || value.startsWith('rgba(') || value.includes('/')
}

function solidColor(
  baseTokens: ThemeTokens | undefined,
  mode: 'light' | 'dark',
  name: SolidSurfaceKey,
  fallbackName?: SolidSurfaceKey,
): string {
  const candidate = baseTokens?.[name]
  if (candidate !== undefined && candidate.length > 0 && !isAlphaColor(candidate)) {
    return candidate
  }
  if (fallbackName !== undefined) {
    const fallbackCandidate = baseTokens?.[fallbackName]
    if (fallbackCandidate !== undefined && fallbackCandidate.length > 0 && !isAlphaColor(fallbackCandidate)) {
      return fallbackCandidate
    }
  }
  return DEEPSEEK_SOLID_SURFACES[mode][name]
}

/**
 * Lift dark near-black `#rgb`/`#rrggbb`/`rgb(...)` colors slightly toward white so
 * frosted dark glass cards read as elevated glass panes rather than dark holes.
 * Returns `0`-lift or non-parsable colors unchanged; reaches exact solid at `ratio <= 0`.
 */
function liftDarkColor(color: string, ratio: number): string {
  if (ratio <= 0) return color
  const clamped = Math.min(1, Math.max(0, ratio))
  const trimmed = color.trim()
  let r: number | null = null
  let g: number | null = null
  let b: number | null = null

  if (trimmed.startsWith('#')) {
    const body = trimmed.slice(1)
    const full = body.length === 3
      ? `${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}`
      : body.length === 6 || body.length === 8
        ? body.slice(0, 6)
        : null
    if (full !== null) {
      const pr = Number.parseInt(full.slice(0, 2), 16)
      const pg = Number.parseInt(full.slice(2, 4), 16)
      const pb = Number.parseInt(full.slice(4, 6), 16)
      if (!Number.isNaN(pr) && !Number.isNaN(pg) && !Number.isNaN(pb)) {
        r = pr
        g = pg
        b = pb
      }
    }
  } else {
    const rgbMatch = /^rgb\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)$/i.exec(trimmed)
    if (rgbMatch !== null) {
      r = Number.parseInt(rgbMatch[1]!, 10)
      g = Number.parseInt(rgbMatch[2]!, 10)
      b = Number.parseInt(rgbMatch[3]!, 10)
    }
  }

  if (r === null || g === null || b === null) return color
  const nr = Math.round(r + (255 - r) * clamped)
  const ng = Math.round(g + (255 - g) * clamped)
  const nb = Math.round(b + (255 - b) * clamped)
  return `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`
}

function mixAlpha(solid: string, alphaPercent: number): string {
  if (alphaPercent <= 0) return 'transparent'
  if (alphaPercent >= 100) return solid
  return `color-mix(in srgb, ${solid} ${alphaPercent}%, transparent)`
}

function translucentSurface(
  solid: string,
  alphaPercent: number,
  mode: 'light' | 'dark',
  darkLiftRatio: number,
): string {
  if (alphaPercent >= 100) return solid
  const tinted = mode === 'dark' && darkLiftRatio > 0 ? liftDarkColor(solid, darkLiftRatio) : solid
  return mixAlpha(tinted, alphaPercent)
}

/**
 * Compute L0–L3 optical translucency percentages and filter strings for the
 * full 0–100 glass slider range.
 * @param input - active backdrop mode, palette half, skin, and sliders.
 * @returns deterministic optical metrics.
 */
export function computeOpticalMetrics(input: OpticalMaterialInput): OpticalMaterialMetrics {
  const flatChrome = input.minimal === true || input.skin === 'codex'
  const lowPower = input.lowPowerGpu === true
  const terminalAlpha = flatChrome || input.backdrop === 'solid'
    ? 100
    : clampInt(input.terminalOpacity ?? 75, 0, 100)

  if (flatChrome) {
    return {
      flatChrome: true,
      effectiveSolidity: 100,
      l0TintPercent: 100,
      l1TabAlpha: 100,
      l1RowAlpha: 100,
      l2SurfaceAlpha: 100,
      l3ComposerAlpha: 100,
      l3MenuAlpha: 100,
      l3PanelAlpha: 100,
      l3PanelCardAlpha: 100,
      l3ModalPanelAlpha: 100,
      terminalAlpha,
      composerBackdropFilter: 'none',
      modalBackdropFilter: 'none',
      highTranslucency: false,
    }
  }

  if (input.backdrop === 'solid') {
    return {
      flatChrome: false,
      effectiveSolidity: 100,
      l0TintPercent: 100,
      l1TabAlpha: 100,
      l1RowAlpha: 100,
      l2SurfaceAlpha: 100,
      l3ComposerAlpha: 100,
      l3MenuAlpha: input.mode === 'dark' ? 68 : 74,
      l3PanelAlpha: 100,
      l3PanelCardAlpha: 100,
      l3ModalPanelAlpha: 100,
      terminalAlpha,
      composerBackdropFilter: 'none',
      modalBackdropFilter: lowPower ? 'blur(14px) saturate(135%)' : 'blur(20px) saturate(145%)',
      highTranslucency: false,
    }
  }

  const transparentLive = input.transparent === true && input.backdrop === 'wallpaper'
  const effectiveSolidity = transparentLive ? 0 : clampInt(input.glassOpacity, 0, 100)
  const s = effectiveSolidity / 100

  if (input.backdrop === 'acrylic' || input.backdrop === 'crystal') {
    const isDark = input.mode === 'dark'
    const isCrystal = input.backdrop === 'crystal'
    const l0TintPercent = s >= 1
      ? 100
      : isCrystal
        ? (isDark ? Math.round(10 + 76 * s) : Math.round(18 + 74 * s))
        : (isDark ? Math.round(12 + 78 * s) : Math.round(22 + 72 * s))
    const l2SurfaceAlpha = s >= 1
      ? 100
      : isCrystal
        ? (isDark ? Math.round(16 + 72 * s) : Math.round(24 + 68 * s))
        : (isDark ? Math.round(20 + 68 * s) : Math.round(30 + 62 * s))
    const l1TabAlpha = isDark ? Math.round(22 + 78 * s) : Math.round(52 + 48 * s)
    const l1RowAlpha = isDark ? Math.round(18 + 82 * s) : Math.round(44 + 56 * s)
    const l3ComposerAlpha = isDark ? Math.round(36 + 64 * s) : Math.round(52 + 48 * s)
    const l3MenuAlpha = Math.round(56 + 30 * s)
    const l3PanelAlpha = isDark ? Math.round(32 + 68 * s) : Math.round(46 + 54 * s)
    const l3PanelCardAlpha = isDark ? Math.round(38 + 62 * s) : Math.round(52 + 48 * s)
    const l3ModalPanelAlpha = s >= 1
      ? 100
      : (isDark ? Math.round(24 + 72 * s) : Math.round(32 + 64 * s))
    return {
      flatChrome: false,
      effectiveSolidity,
      l0TintPercent,
      l1TabAlpha,
      l1RowAlpha,
      l2SurfaceAlpha,
      l3ComposerAlpha,
      l3MenuAlpha,
      l3PanelAlpha,
      l3PanelCardAlpha,
      l3ModalPanelAlpha,
      terminalAlpha,
      composerBackdropFilter: 'none',
      modalBackdropFilter: s < 0.98
        ? (lowPower ? 'blur(12px) saturate(130%)' : 'blur(18px) saturate(145%)')
        : 'none',
      highTranslucency: s < 0.96,
    }
  }

  // Gradient & wallpaper backdrops
  if (transparentLive) {
    return {
      flatChrome: false,
      effectiveSolidity: 0,
      l0TintPercent: 0,
      l1TabAlpha: 0,
      l1RowAlpha: 0,
      l2SurfaceAlpha: 0,
      l3ComposerAlpha: 24,
      l3MenuAlpha: 58,
      l3PanelAlpha: 0,
      l3PanelCardAlpha: 16,
      l3ModalPanelAlpha: input.mode === 'dark' ? 18 : 26,
      terminalAlpha,
      composerBackdropFilter: lowPower ? 'none' : 'blur(12px) saturate(125%)',
      modalBackdropFilter: lowPower ? 'blur(14px) saturate(135%)' : 'blur(22px) saturate(150%)',
      highTranslucency: true,
    }
  }

  // Painted backdrops (gradient / wallpaper): keep total effective L2 workspace
  // opacity equal to the canonical `l2Total` curve (`14 + 80 * s`) while
  // assigning a restrained L0 frame/sidebar tint and the remaining incremental
  // alpha to L2 so L0 < L2 < L3 holds without double-darkening the workspace.
  const l2Total = Math.round(14 + 80 * s)
  const l0TintPercent = s >= 1 ? 84 : Math.round((s ** 1.2) * 80)
  const l1TabAlpha = Math.round(22 + 74 * s)
  const l1RowAlpha = Math.round(16 + 72 * s)
  const l2SurfaceAlpha = Math.max(
    0,
    Math.round(((l2Total - l0TintPercent) / Math.max(1, 100 - l0TintPercent)) * 100),
  )
  const l3ComposerAlpha = Math.round(32 + 64 * s)
  const l3MenuAlpha = Math.round(46 + 38 * s)
  const l3PanelAlpha = Math.round(26 + 70 * s)
  const l3PanelCardAlpha = Math.round(34 + 62 * s)
  const l3ModalPanelAlpha = s >= 1
    ? 100
    : (input.mode === 'dark' ? Math.round(16 + 76 * s) : Math.round(24 + 70 * s))
  return {
    flatChrome: false,
    effectiveSolidity,
    l0TintPercent,
    l1TabAlpha,
    l1RowAlpha,
    l2SurfaceAlpha,
    l3ComposerAlpha,
    l3MenuAlpha,
    l3PanelAlpha,
    l3PanelCardAlpha,
    l3ModalPanelAlpha,
    terminalAlpha,
    composerBackdropFilter: s < 0.96 && !lowPower ? 'blur(12px) saturate(125%)' : 'none',
    modalBackdropFilter: s < 0.98
      ? (lowPower ? 'blur(14px) saturate(135%)' : 'blur(22px) saturate(150%)')
      : 'none',
    highTranslucency: l2Total <= 42,
  }
}

/**
 * Project L0–L3 optical material tokens for `body.style` (and pre-plugin boot).
 *
 * Keeps `--dsh-panel-elevated-bg` solid so `design-platform.css`'s single menu
 * formula (`color-mix(..., var(--dsh-l3-menu-alpha), transparent)`) never
 * double-multiplies alpha.
 *
 * @param input - active backdrop mode, palette half, skin, sliders, and solid base tokens.
 * @returns CSS custom-property dictionary ready to merge into `ThemeDefinition.tokens`.
 */
type VibrancyTier = 'acrylic' | 'crystal' | 'ambient'

interface VibrancyLabelPalette {
  readonly primary: string
  readonly primaryDimmed: string
  readonly secondary: string
  readonly tertiary: string
  readonly caption: string
  readonly dimmed: string
  readonly menuIcon: string
  readonly errorPrimary: string
}

const VIBRANCY_LABEL_PALETTES: Record<'dark' | 'light', Record<VibrancyTier, VibrancyLabelPalette>> = {
  dark: {
    acrylic: {
      primary: 'rgba(255, 255, 255, 0.96)',
      primaryDimmed: 'rgba(255, 255, 255, 0.88)',
      secondary: 'rgba(255, 255, 255, 0.82)',
      tertiary: 'rgba(255, 255, 255, 0.66)',
      caption: 'rgba(255, 255, 255, 0.52)',
      dimmed: 'rgba(255, 255, 255, 0.42)',
      menuIcon: 'rgba(255, 255, 255, 0.74)',
      errorPrimary: '#ffa1a1',
    },
    crystal: {
      primary: 'rgba(255, 255, 255, 0.96)',
      primaryDimmed: 'rgba(255, 255, 255, 0.88)',
      secondary: 'rgba(255, 255, 255, 0.90)',
      tertiary: 'rgba(255, 255, 255, 0.80)',
      caption: 'rgba(255, 255, 255, 0.68)',
      dimmed: 'rgba(255, 255, 255, 0.56)',
      menuIcon: 'rgba(255, 255, 255, 0.74)',
      errorPrimary: '#ffa1a1',
    },
    ambient: {
      // Dark ambient fluid shader caps canvas luminance at Y <= 0.125 and keeps L0 sidebar transparent.
      primary: 'rgba(255, 255, 255, 0.97)',
      primaryDimmed: 'rgba(255, 255, 255, 0.92)',
      secondary: 'rgba(255, 255, 255, 0.92)',
      tertiary: 'rgba(255, 255, 255, 0.87)',
      caption: 'rgba(255, 255, 255, 0.83)',
      dimmed: 'rgba(255, 255, 255, 0.66)',
      menuIcon: 'rgba(255, 255, 255, 0.84)',
      errorPrimary: '#ffc0c0',
    },
  },
  light: {
    acrylic: {
      primary: 'rgba(12, 16, 24, 0.92)',
      primaryDimmed: 'rgba(12, 16, 24, 0.86)',
      secondary: 'rgba(16, 22, 34, 0.74)',
      tertiary: 'rgba(20, 28, 44, 0.58)',
      caption: 'rgba(20, 28, 44, 0.46)',
      dimmed: 'rgba(20, 28, 44, 0.36)',
      menuIcon: 'rgba(16, 22, 34, 0.68)',
      errorPrimary: '#c81e1e',
    },
    crystal: {
      primary: 'rgba(12, 16, 24, 0.92)',
      primaryDimmed: 'rgba(12, 16, 24, 0.86)',
      secondary: 'rgba(16, 22, 34, 0.86)',
      tertiary: 'rgba(20, 28, 44, 0.74)',
      caption: 'rgba(20, 28, 44, 0.62)',
      dimmed: 'rgba(20, 28, 44, 0.50)',
      menuIcon: 'rgba(16, 22, 34, 0.68)',
      errorPrimary: '#c81e1e',
    },
    ambient: {
      // Light ambient fluid shader keeps canvas luminance at Y >= 0.68 across L0/L2 layers.
      primary: 'rgba(12, 16, 24, 0.94)',
      primaryDimmed: 'rgba(12, 16, 24, 0.88)',
      secondary: 'rgba(16, 22, 34, 0.88)',
      tertiary: 'rgba(20, 28, 44, 0.80)',
      caption: 'rgba(20, 28, 44, 0.72)',
      dimmed: 'rgba(20, 28, 44, 0.56)',
      menuIcon: 'rgba(16, 22, 34, 0.76)',
      errorPrimary: '#b01818',
    },
  },
}

type TranslucentTuple = readonly [
  token: SolidSurfaceKey,
  fallback: SolidSurfaceKey | undefined,
  alphaPercent: number,
  darkLiftRatio: number,
]

function applyTranslucentTable(
  tokens: ThemeTokens,
  base: ThemeTokens | undefined,
  mode: 'light' | 'dark',
  rows: readonly TranslucentTuple[],
): void {
  for (const [token, fallback, alphaPercent, darkLiftRatio] of rows) {
    tokens[token] = translucentSurface(solidColor(base, mode, token, fallback), alphaPercent, mode, darkLiftRatio)
  }
}

export function computeOpticalMaterial(input: OpticalMaterialInput): ThemeTokens {
  const m = computeOpticalMetrics(input)
  const nativeWindowMaterial = input.backdrop === 'acrylic' || input.backdrop === 'crystal'
  const isCrystal = input.backdrop === 'crystal'
  const isPaintedBackdrop = input.backdrop === 'gradient' || input.backdrop === 'wallpaper'
  const transparentLive = input.transparent === true && input.backdrop === 'wallpaper'
  const s = m.effectiveSolidity / 100
  const textShadow = isCrystal
    ? (s < 0.80
        ? (input.mode === 'dark'
            ? '0 1px 2px rgba(0, 0, 0, 0.36)'
            : '0 1px 2px rgba(255, 255, 255, 0.45)')
        : 'none')
    : nativeWindowMaterial
      ? (input.mode === 'dark' && s < 0.14 ? '0 1px 2px rgba(0, 0, 0, 0.22)' : 'none')
      : (m.highTranslucency || (isPaintedBackdrop && s < 0.80))
        ? (input.mode === 'dark'
            ? '0 1px 3px rgba(0, 0, 0, 0.55)'
            : '0 1px 2px rgba(255, 255, 255, 0.55)')
        : 'none'

  const tokens: ThemeTokens = {
    '--dsh-material-solidity': `${m.effectiveSolidity}%`,
    '--dsh-l0-acrylic-tint': `${m.l0TintPercent}%`,
    '--dsh-l1-tab-alpha': `${m.l1TabAlpha}%`,
    '--dsh-l1-row-alpha': `${m.l1RowAlpha}%`,
    '--dsh-l2-surface-alpha': `${m.l2SurfaceAlpha}%`,
    '--dsh-l3-composer-alpha': `${m.l3ComposerAlpha}%`,
    '--dsh-l3-menu-alpha': `${m.l3MenuAlpha}%`,
    '--dsh-l3-panel-alpha': `${m.l3PanelAlpha}%`,
    '--dsh-l3-panel-card-alpha': `${m.l3PanelCardAlpha}%`,
    '--dsh-l3-modal-panel-alpha': `${m.l3ModalPanelAlpha}%`,
    '--dsh-composer-backdrop-filter': m.composerBackdropFilter,
    '--dsh-modal-backdrop-filter': m.modalBackdropFilter,
    '--dsh-glass-text-shadow': textShadow,
    '--dsw-alias-glass-opacity': `${m.effectiveSolidity}%`,
  }

  if (m.flatChrome || input.backdrop === 'solid') {
    return tokens
  }

  const base = input.baseTokens
  const mode = input.mode
  const isDark = mode === 'dark'
  const useGlassLift = nativeWindowMaterial || transparentLive
  const darkCardLift = isDark ? (useGlassLift ? 0.24 : 0.14) * (1 - s) : 0
  const darkSubtleLift = isDark ? (useGlassLift ? 0.20 : 0.12) * (1 - s) : 0
  const darkOverlayLift = isDark ? (useGlassLift ? 0.12 : 0.06) * (1 - s) : 0

  const cardAlpha = transparentLive
    ? 18
    : nativeWindowMaterial
      ? (isDark ? Math.round(28 + 72 * s) : Math.round(48 + 52 * s))
      : m.l3PanelCardAlpha
  const cardHoverAlpha = transparentLive
    ? 28
    : Math.min(100, cardAlpha + Math.round(10 * (1 - s * 0.4)))
  const buttonElevatedAlpha = s >= 1
    ? 100
    : (transparentLive ? (isDark ? 24 : 48) : m.l1TabAlpha)
  const buttonFloatingAlpha = s >= 1
    ? 100
    : (transparentLive ? (isDark ? 56 : 72) : Math.round((isDark ? 56 : 68) + (nativeWindowMaterial ? 44 : 28) * s))
  const buttonFloatingHoverAlpha = s >= 1 ? 100 : Math.min(98, buttonFloatingAlpha + 12)
  const tintWashAlpha = transparentLive
    ? (isDark ? 24 : 36)
    : s >= 1
      ? 100
      : Math.round((isDark ? 30 : 42) + (nativeWindowMaterial ? 70 : 54) * s)
  const badgeWashAlpha = transparentLive
    ? 44
    : s >= 1
      ? 100
      : Math.round(46 + (nativeWindowMaterial ? 54 : 50) * s)
  const diffWashAlpha = transparentLive
    ? 36
    : s >= 1
      ? 100
      : Math.round(38 + (nativeWindowMaterial ? 62 : 58) * s)
  const codeblockAlpha = transparentLive
    ? (isDark ? 34 : 52)
    : Math.round((isDark ? 34 : 52) + (nativeWindowMaterial ? 66 : 44) * s)
  const elevatedOverlayAlpha = s >= 1 ? 100 : Math.round(88 + 10 * s)
  const elevatedSurfaceAlpha = transparentLive
    ? (isDark ? 76 : 82)
    : s >= 1
      ? 100
      : nativeWindowMaterial
        ? (isDark ? Math.round(78 + 20 * s) : Math.round(82 + 16 * s))
        : (isDark ? Math.round(74 + 24 * s) : Math.round(80 + 18 * s))

  const surfaceSolid = solidColor(base, mode, '--dsh-workspace-surface-bg')
  const viewpillSolid = solidColor(base, mode, '--dsh-viewpill-active-bg', '--dsh-panel-elevated-bg')
  const rowSolid = solidColor(base, mode, '--dsh-sidebar-row-selected-bg')
  const composerSolid = solidColor(base, mode, '--dsh-composer-bg')
  const panelSolid = solidColor(base, mode, '--dsh-panel-bg')
  const panelRailSolid = solidColor(base, mode, '--dsh-panel-rail-bg')
  const panelSubtleSolid = solidColor(base, mode, '--dsh-panel-subtle-bg', '--dsw-alias-bg-module-platform')
  const panelCardSolid = solidColor(base, mode, '--dsh-panel-card-bg')
  const elevatedSurfaceSolid = solidColor(base, mode, '--dsh-panel-elevated-surface-bg', '--dsh-panel-elevated-bg')
  const bgBaseSolid = solidColor(base, mode, '--dsw-alias-bg-base')
  const layer1Solid = solidColor(base, mode, '--dsw-alias-bg-layer-1')
  const layer2Solid = solidColor(base, mode, '--dsw-alias-bg-layer-2')
  const docPreviewSolid = solidColor(base, mode, '--dsw-alias-bg-document-preview', '--dsh-panel-rail-bg')
  const codeblockBannerSolid = solidColor(base, mode, '--dsh-codeblock-header-bg', '--dsw-alias-markdown-code-block-banner')
  const codeSegUnselectedSolid = solidColor(base, mode, '--dsw-alias-markdown-code-segment-unselected', '--dsh-codeblock-header-bg')
  const viewpillTrackSolid = solidColor(base, mode, '--dsh-viewpill-track-bg', '--dsh-panel-rail-bg')
  const menuGroupSolid = solidColor(base, mode, '--dsw-alias-menu-group-header-fill', '--dsh-panel-elevated-bg')

  // Painted backdrops (gradient / non-transparent wallpaper) tint L0 chrome with the
  // active family's frame/sidebar hue at `l0TintPercent` so sidebar & topbar visibly follow
  // theme switches while preserving translucency. Native materials and full-transparent
  // wallpaper keep L0 chrome bars transparent so the compositor / wallpaper shines through.
  const frameSolid = solidColor(base, mode, '--dsh-chrome-topbar-bg', '--dsw-specific-sidebar-fill')
  const sidebarSolid = solidColor(base, mode, '--dsh-sidebar-bg', '--dsw-specific-sidebar-fill')
  if (isPaintedBackdrop && !transparentLive) {
    tokens['--dsh-chrome-topbar-bg'] = mixAlpha(frameSolid, m.l0TintPercent)
    tokens['--dsh-sidebar-bg'] = mixAlpha(sidebarSolid, m.l0TintPercent)
    tokens['--dsw-specific-sidebar-fill'] = mixAlpha(sidebarSolid, m.l0TintPercent)
  } else {
    tokens['--dsh-chrome-topbar-bg'] = 'transparent'
    tokens['--dsh-sidebar-bg'] = 'transparent'
    tokens['--dsw-specific-sidebar-fill'] = 'transparent'
  }
  const elevatedPillBg = mode === 'dark' && s < 0.96
    ? (transparentLive
        ? 'rgba(255, 255, 255, 0.14)'
        : nativeWindowMaterial
          ? `rgba(255, 255, 255, ${(0.125 + 0.075 * s).toFixed(3)})`
          : `rgba(255, 255, 255, ${(0.12 + 0.07 * s).toFixed(3)})`)
    : (mode === 'light' && transparentLive
        ? 'rgba(255, 255, 255, 0.56)'
        : mixAlpha(viewpillSolid, mode === 'light' && s < 0.96 ? Math.max(m.l1TabAlpha, Math.round(62 + 36 * s)) : m.l1TabAlpha))
  const workspaceSurfaceBg = mixAlpha(surfaceSolid, m.l2SurfaceAlpha)
  tokens['--dsh-workspace-surface-bg'] = workspaceSurfaceBg
  tokens['--dsh-chrome-tab-active-bg'] = workspaceSurfaceBg
  if (s < 0.96) {
    tokens['--dsh-chrome-tab-active-shadow'] = mode === 'dark'
      ? '0 0 0 0.5px var(--dsh-workspace-surface-border), 0 1px 2px rgba(0, 0, 0, 0.10)'
      : '0 0 0 0.5px var(--dsh-workspace-surface-border), 0 1px 2px rgba(15, 23, 42, 0.05)'
  }
  tokens['--dsh-sidebar-row-selected-bg'] = mode === 'dark' && s < 0.96
    ? (transparentLive
        ? 'rgba(255, 255, 255, 0.11)'
        : nativeWindowMaterial
          ? `rgba(255, 255, 255, ${(0.095 + 0.065 * s).toFixed(3)})`
          : `rgba(255, 255, 255, ${(0.095 + 0.055 * s).toFixed(3)})`)
    : (mode === 'light' && transparentLive
        ? 'rgba(255, 255, 255, 0.42)'
        : mixAlpha(rowSolid, m.l1RowAlpha))
  tokens['--dsh-composer-bg'] = mixAlpha(composerSolid, m.l3ComposerAlpha)
  tokens['--dsh-panel-bg'] = mixAlpha(panelSolid, m.l3PanelAlpha)
  tokens['--dsh-modal-panel-bg'] = translucentSurface(panelSolid, m.l3ModalPanelAlpha, mode, darkOverlayLift)
  if (s < 1) {
    tokens['--dsh-modal-mask-bg'] = mode === 'dark' ? 'rgba(0, 0, 0, 0.16)' : 'rgba(0, 0, 0, 0.08)'
  }
  tokens['--dsh-panel-rail-bg'] = s >= 1
    ? panelRailSolid
    : mode === 'dark'
      ? (transparentLive ? 'rgba(0, 0, 0, 0.06)' : 'rgba(0, 0, 0, 0.05)')
      : (transparentLive ? 'rgba(15, 23, 42, 0.045)' : 'rgba(15, 23, 42, 0.035)')
  tokens['--dsh-panel-subtle-bg'] = s >= 1
    ? panelSubtleSolid
    : (mode === 'dark' ? 'rgba(255, 255, 255, 0.045)' : 'rgba(15, 23, 42, 0.04)')
  tokens['--dsh-panel-card-bg'] = translucentSurface(panelCardSolid, m.l3PanelCardAlpha, mode, darkCardLift)
  tokens['--dsh-panel-elevated-surface-bg'] = translucentSurface(elevatedSurfaceSolid, elevatedSurfaceAlpha, mode, darkOverlayLift)

  // Compatibility alias tokens aligned with the same optical ladder.
  // Painted backdrops tint L0 directly on `.frame` via `--dsh-chrome-topbar-bg`,
  // so `body` (`--dsw-alias-bg-base`) stays transparent to prevent double-tinting.
  tokens['--dsw-alias-bg-base'] = isPaintedBackdrop ? 'transparent' : mixAlpha(bgBaseSolid, m.l0TintPercent)
  tokens['--dsw-alias-bg-layer-1'] = mixAlpha(layer1Solid, m.l2SurfaceAlpha)
  tokens['--dsw-alias-bg-layer-2'] = mixAlpha(layer2Solid, m.l3PanelCardAlpha)
  tokens['--dsw-alias-terminal-pane'] = mixAlpha(bgBaseSolid, m.terminalAlpha)

  // Embedded cards, sub-layers, buttons, codeblocks, diffs, and overlay surfaces
  applyTranslucentTable(tokens, base, mode, [
    ['--dsw-alias-bg-layer-3', '--dsh-panel-elevated-bg', transparentLive ? 26 : m.l3ComposerAlpha, darkCardLift * 0.85],
    ['--dsw-alias-bg-module-platform', '--dsh-panel-bg', tintWashAlpha, darkSubtleLift],
    ['--dsw-alias-bg-multi-select', '--dsh-panel-bg', tintWashAlpha, darkSubtleLift],
    ['--dsw-alias-phone-drawer-canvas', '--dsh-panel-bg', elevatedSurfaceAlpha, darkOverlayLift],
    ['--dsw-alias-card-fill', '--dsh-panel-card-bg', cardAlpha, darkCardLift],
    ['--dsw-alias-card-fill-hover', '--dsh-panel-card-bg', cardHoverAlpha, Math.min(0.45, darkCardLift * 1.18)],
    ['--dsw-alias-settings-card-fill', '--dsh-panel-card-bg', cardAlpha, darkCardLift],
    ['--dsw-alias-markdown-placeholder', '--dsh-panel-bg', tintWashAlpha, darkSubtleLift],
    ['--dsw-alias-illustration-background', '--dsh-panel-card-bg', cardAlpha, darkCardLift],
    ['--dsw-alias-button-elevated-fill', '--dsh-panel-elevated-bg', buttonElevatedAlpha, darkCardLift * 0.8],
    ['--dsw-alias-button-floating-fill', '--dsh-panel-card-bg', buttonFloatingAlpha, darkCardLift],
    ['--dsw-alias-button-floating-hover', '--dsh-panel-card-bg', buttonFloatingHoverAlpha, Math.min(0.45, darkCardLift * 1.2)],
    ['--dsw-alias-button-ghost-active-fill', '--dsh-panel-rail-bg', tintWashAlpha, darkCardLift * 0.85],
    ['--dsw-alias-button-ghost-active-hover', '--dsh-panel-rail-bg', Math.min(100, tintWashAlpha + Math.round(10 * (1 - s * 0.4))), darkCardLift],
    ['--dsw-alias-interactive-bg-hover-solid', '--dsh-panel-card-bg', cardHoverAlpha, darkCardLift],
    ['--dsw-specific-sidebar-nav-item-active', '--dsh-sidebar-row-selected-bg', transparentLive ? (isDark ? 24 : 42) : (isDark ? Math.round(26 + 74 * s) : m.l1RowAlpha), darkCardLift],
    ['--dsw-specific-sidebar-nav-item-active-accent', '--dsw-specific-bubble', transparentLive ? (isDark ? 34 : 52) : Math.round((isDark ? 36 : 56) + (nativeWindowMaterial ? 64 : 40) * s), darkSubtleLift * 0.7],
    ['--dsw-alias-markdown-code-block', '--dsh-codeblock-bg', codeblockAlpha, darkSubtleLift * 0.55],
    ['--dsh-codeblock-bg', '--dsw-alias-markdown-code-block', codeblockAlpha, darkSubtleLift * 0.55],
    ['--dsw-alias-markdown-code-segment-selected', '--dsh-panel-elevated-bg', buttonElevatedAlpha, darkCardLift * 0.9],
    ['--dsw-alias-markdown-citation', '--dsh-panel-card-bg', tintWashAlpha, darkCardLift],
    ['--dsw-alias-markdown-tag', '--dsh-panel-subtle-bg', tintWashAlpha, darkCardLift],
    ['--dsw-specific-input-major', '--dsh-composer-bg', m.l3ComposerAlpha, darkCardLift * 0.75],
    ['--dsw-specific-login-input', '--dsh-codeblock-bg', m.l3ComposerAlpha, darkCardLift * 0.65],
    ['--dsw-specific-selector', '--dsh-panel-bg', cardAlpha, darkCardLift],
    ['--dsw-specific-tip', '--dsh-panel-bg', tintWashAlpha, darkSubtleLift],
    ['--dsw-specific-bubble', '--dsh-bubble-user-bg', transparentLive ? (isDark ? 64 : 76) : Math.round((isDark ? 68 : 78) + (nativeWindowMaterial ? 32 : 18) * s), darkSubtleLift * 0.5],
    ['--dsw-specific-bubble-highlight', '--dsw-specific-bubble', transparentLive ? (isDark ? 72 : 82) : Math.round((isDark ? 74 : 84) + (nativeWindowMaterial ? 26 : 14) * s), darkSubtleLift * 0.5],
    ['--dsw-alias-hovercard-bg', '--dsh-panel-elevated-bg', elevatedOverlayAlpha, darkOverlayLift],
    ['--dsw-alias-tooltip-bg', '--dsh-panel-elevated-bg', elevatedOverlayAlpha, darkOverlayLift],
    ['--dsw-alias-toast-bg', '--dsh-panel-elevated-bg', elevatedOverlayAlpha, darkOverlayLift],
    ['--dsw-alias-file-diff-added-bg', undefined, diffWashAlpha, darkSubtleLift * 0.5],
    ['--dsw-alias-file-diff-added-gutter', undefined, diffWashAlpha, darkSubtleLift * 0.5],
    ['--dsw-alias-file-diff-deleted-bg', undefined, diffWashAlpha, darkSubtleLift * 0.5],
    ['--dsw-alias-file-diff-deleted-gutter', undefined, diffWashAlpha, darkSubtleLift * 0.5],
    ['--dsw-alias-state-success-tertiary', undefined, badgeWashAlpha, darkSubtleLift * 0.55],
    ['--dsw-alias-state-warn-tertiary', undefined, badgeWashAlpha, darkSubtleLift * 0.55],
  ])

  tokens['--dsw-alias-bg-document-preview'] = transparentLive
    ? (isDark ? 'rgba(0, 0, 0, 0.16)' : 'rgba(15, 23, 42, 0.045)')
    : translucentSurface(docPreviewSolid, m.l3PanelAlpha, mode, darkSubtleLift * 0.6)
  tokens['--dsh-viewpill-track-bg'] = s >= 1
    ? viewpillTrackSolid
    : (isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.055)')
  tokens['--dsh-viewpill-active-bg'] = transparentLive
    ? (isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.56)')
    : elevatedPillBg
  if (s < 0.96) {
    tokens['--dsh-viewpill-active-shadow'] = isDark
      ? '0 1px 2px rgba(0, 0, 0, 0.10)'
      : '0 1px 2px rgba(15, 23, 42, 0.05)'
  }

  const codeblockHeaderBg = s >= 1
    ? codeblockBannerSolid
    : (isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(15, 23, 42, 0.045)')
  tokens['--dsw-alias-markdown-code-block-banner'] = codeblockHeaderBg
  tokens['--dsh-codeblock-header-bg'] = codeblockHeaderBg
  tokens['--dsw-alias-markdown-code-segment-unselected'] = s >= 1
    ? codeSegUnselectedSolid
    : (isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(15, 23, 42, 0.04)')

  // Light mode defines solid turn triggers; DeepSeek dark already leaves them rgba-translucent.
  const turnTriggerCandidate = base?.['--dsw-alias-turn-trigger-bg']
  if (base !== undefined ? !isAlphaColor(turnTriggerCandidate) : !isDark) {
    const turnTriggerSolid = turnTriggerCandidate && turnTriggerCandidate.length > 0
      ? turnTriggerCandidate
      : DEEPSEEK_SOLID_SURFACES[mode]['--dsw-alias-turn-trigger-bg']
    tokens['--dsw-alias-turn-trigger-bg'] = translucentSurface(turnTriggerSolid, tintWashAlpha, mode, darkSubtleLift * 0.55)
  }
  const turnTriggerHoverCandidate = base?.['--dsw-alias-turn-trigger-bg-hover']
  if (turnTriggerHoverCandidate !== undefined && turnTriggerHoverCandidate.length > 0 && !isAlphaColor(turnTriggerHoverCandidate)) {
    tokens['--dsw-alias-turn-trigger-bg-hover'] = translucentSurface(
      turnTriggerHoverCandidate,
      Math.min(100, tintWashAlpha + 10),
      mode,
      darkCardLift,
    )
  }

  tokens['--dsw-alias-menu-group-header-fill'] = mixAlpha(
    menuGroupSolid,
    transparentLive ? 78 : s >= 1 ? 94 : Math.round(78 + 16 * s),
  )

  const businessTertiaryCandidate = base?.['--dsw-alias-state-business-tertiary']
  if (businessTertiaryCandidate !== undefined && businessTertiaryCandidate.length > 0 && !isAlphaColor(businessTertiaryCandidate)) {
    tokens['--dsw-alias-state-business-tertiary'] = translucentSurface(
      businessTertiaryCandidate,
      badgeWashAlpha,
      mode,
      darkSubtleLift * 0.55,
    )
  }

  const bubbleBg = tokens['--dsw-specific-bubble']
  if (bubbleBg !== undefined && (base?.['--dsh-bubble-user-bg'] !== undefined || (nativeWindowMaterial && s >= 0.96))) {
    tokens['--dsh-bubble-user-bg'] = bubbleBg
  }

  const vibrancyTier: VibrancyTier | null = nativeWindowMaterial
    ? (s < 0.96 ? (isCrystal ? 'crystal' : 'acrylic') : null)
    : isPaintedBackdrop
      ? 'ambient'
      : null
  if (vibrancyTier !== null) {
    const palette = VIBRANCY_LABEL_PALETTES[mode][vibrancyTier]
    tokens['--dsw-alias-label-primary'] = palette.primary
    tokens['--dsw-alias-label-primary-bluish'] = palette.primary
    tokens['--dsw-alias-label-primary-dimmed'] = palette.primaryDimmed
    tokens['--dsw-alias-label-secondary'] = palette.secondary
    tokens['--dsw-alias-label-tertiary'] = palette.tertiary
    tokens['--dsw-alias-label-caption'] = palette.caption
    tokens['--dsw-alias-label-dimmed'] = palette.dimmed
    tokens['--dsw-alias-menu-icon'] = palette.menuIcon
    tokens['--dsw-alias-state-error-primary'] = palette.errorPrimary
    tokens['--dsw-alias-state-error-secondary'] = palette.errorPrimary

    if (mode === 'dark') {
      tokens['--dsw-alias-link'] = '#93c5ff'
      tokens['--dsw-alias-markdown-inline-code'] = 'rgba(255, 255, 255, 0.13)'
      tokens['--dsw-alias-border-l1'] = 'rgba(255, 255, 255, 0.09)'
      tokens['--dsw-alias-border-l2'] = 'rgba(255, 255, 255, 0.14)'
      tokens['--dsw-alias-border-l3'] = 'rgba(255, 255, 255, 0.20)'
      tokens['--dsw-alias-interactive-bg-hover'] = 'rgba(255, 255, 255, 0.09)'
      tokens['--dsw-alias-interactive-bg-active'] = 'rgba(255, 255, 255, 0.15)'
      tokens['--dsh-sidebar-row-hover-bg'] = 'rgba(255, 255, 255, 0.065)'
      tokens['--dsh-sidebar-row-selected-border'] = 'rgba(255, 255, 255, 0.14)'
      tokens['--dsh-sidebar-row-selected-shadow'] = '0 1px 2px rgba(0, 0, 0, 0.10)'
      tokens['--dsh-workspace-surface-border'] = 'rgba(255, 255, 255, 0.14)'
      tokens['--dsh-workspace-surface-shadow'] = '0 8px 28px rgba(0, 0, 0, 0.22), inset 0 0.5px 0 rgba(255, 255, 255, 0.14)'
      tokens['--dsh-composer-border'] = 'rgba(255, 255, 255, 0.16)'
      tokens['--dsh-composer-shadow'] =
        '0 0 0 0.5px rgba(255, 255, 255, 0.16), 0 2px 6px -1px rgba(0, 0, 0, 0.16), 0 10px 28px -4px rgba(0, 0, 0, 0.22), 0 16px 36px -12px rgba(0, 0, 0, 0), inset 0 1px 0 rgba(255, 255, 255, 0.16)'
      tokens['--dsh-composer-hover-shadow'] =
        '0 0 0 0.5px rgba(255, 255, 255, 0.20), 0 3px 8px -2px rgba(0, 0, 0, 0.20), 0 12px 30px -6px rgba(0, 0, 0, 0.28), 0 20px 44px -12px rgba(0, 0, 0, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.20)'
      tokens['--dsh-composer-focus-shadow'] =
        '0 0 0 1px rgba(255, 255, 255, 0.24), 0 4px 10px -2px rgba(0, 0, 0, 0.24), 0 14px 34px -6px rgba(0, 0, 0, 0.36), 0 24px 52px -12px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.24)'
      if (base?.['--dsh-bubble-user-bg'] === undefined) {
        tokens['--dsh-bubble-user-bg'] = 'linear-gradient(135deg, rgba(44, 88, 168, 0.78), rgba(29, 58, 118, 0.84))'
        tokens['--dsh-bubble-user-border'] = 'rgba(147, 197, 255, 0.34)'
      }
    } else {
      tokens['--dsw-alias-link'] = '#1557f0'
      tokens['--dsw-alias-markdown-inline-code'] = 'rgba(15, 23, 42, 0.08)'
      tokens['--dsw-alias-border-l1'] = 'rgba(15, 23, 42, 0.07)'
      tokens['--dsw-alias-border-l2'] = 'rgba(15, 23, 42, 0.11)'
      tokens['--dsw-alias-border-l3'] = 'rgba(15, 23, 42, 0.16)'
      tokens['--dsw-alias-interactive-bg-hover'] = 'rgba(15, 23, 42, 0.06)'
      tokens['--dsw-alias-interactive-bg-active'] = 'rgba(15, 23, 42, 0.11)'
      tokens['--dsh-sidebar-row-hover-bg'] = 'rgba(15, 23, 42, 0.05)'
      tokens['--dsh-sidebar-row-selected-border'] = 'rgba(15, 23, 42, 0.09)'
      tokens['--dsh-sidebar-row-selected-shadow'] = '0 1px 4px rgba(15, 23, 42, 0.07), inset 0 1px 0 rgba(255, 255, 255, 0.78)'
      tokens['--dsh-workspace-surface-border'] = 'rgba(15, 23, 42, 0.11)'
      tokens['--dsh-workspace-surface-shadow'] = '0 6px 22px rgba(15, 23, 42, 0.08), inset 0 0.5px 0 rgba(255, 255, 255, 0.90)'
      tokens['--dsh-composer-border'] = 'rgba(15, 23, 42, 0.12)'
      tokens['--dsh-composer-shadow'] =
        '0 0 0 0.5px rgba(15, 23, 42, 0.12), 0 1px 4px -1px rgba(17, 20, 26, 0.045), 0 8px 24px -4px rgba(17, 20, 26, 0.08), 0 14px 32px -12px rgba(17, 20, 26, 0), inset 0 1px 0 rgba(255, 255, 255, 0.92)'
      tokens['--dsh-composer-hover-shadow'] =
        '0 0 0 0.5px rgba(15, 23, 42, 0.16), 0 2px 6px -1px rgba(17, 20, 26, 0.055), 0 10px 26px -5px rgba(17, 20, 26, 0.095), 0 18px 38px -12px rgba(17, 20, 26, 0.055), inset 0 1px 0 rgba(255, 255, 255, 0.94)'
      tokens['--dsh-composer-focus-shadow'] =
        '0 0 0 1px rgba(15, 23, 42, 0.18), 0 3px 8px -2px rgba(17, 20, 26, 0.06), 0 12px 28px -6px rgba(17, 20, 26, 0.11), 0 22px 46px -12px rgba(17, 20, 26, 0.105), inset 0 1px 0 rgba(255, 255, 255, 0.96)'
      if (base?.['--dsh-bubble-user-bg'] === undefined) {
        tokens['--dsh-bubble-user-bg'] = 'rgba(230, 240, 255, 0.88)'
        tokens['--dsh-bubble-user-border'] = 'rgba(21, 87, 240, 0.22)'
      }
    }
  }

  return tokens
}
