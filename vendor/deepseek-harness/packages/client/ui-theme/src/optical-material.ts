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
    '--dsw-specific-sidebar-fill': '#f0f2f5',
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
  }),
  dark: Object.freeze({
    '--dsw-alias-bg-base': '#181a1f',
    '--dsw-alias-bg-layer-1': '#181a1f',
    '--dsw-alias-bg-layer-2': '#1f2229',
    '--dsw-specific-sidebar-fill': '#111215',
    '--dsh-chrome-topbar-bg': '#111215',
    '--dsh-sidebar-bg': '#111215',
    '--dsh-chrome-tab-active-bg': '#22252d',
    '--dsh-sidebar-row-selected-bg': '#1f2229',
    '--dsh-workspace-surface-bg': '#181a1f',
    '--dsh-composer-bg': '#22252d',
    '--dsh-panel-bg': '#16181d',
    '--dsh-panel-rail-bg': '#13151a',
    '--dsh-panel-subtle-bg': '#1c1f26',
    '--dsh-panel-card-bg': '#1f2229',
    '--dsh-panel-elevated-bg': '#252831',
  }),
})

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max
  return Math.min(max, Math.max(min, Math.round(value)))
}

function solidColor(
  baseTokens: ThemeTokens | undefined,
  mode: 'light' | 'dark',
  name: keyof typeof DEEPSEEK_SOLID_SURFACES.light,
): string {
  const candidate = baseTokens?.[name]
  if (candidate !== undefined && candidate.length > 0 && !candidate.includes('color-mix')) {
    return candidate
  }
  return DEEPSEEK_SOLID_SURFACES[mode][name]
}

function mixAlpha(solid: string, alphaPercent: number): string {
  if (alphaPercent <= 0) return 'transparent'
  if (alphaPercent >= 100) return solid
  return `color-mix(in srgb, ${solid} ${alphaPercent}%, transparent)`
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
    const l2Total = s >= 1
      ? 100
      : isCrystal
        ? (isDark ? Math.round(18 + 74 * s) : Math.round(28 + 66 * s))
        : (isDark ? Math.round(22 + 72 * s) : Math.round(32 + 64 * s))
    const l2SurfaceAlpha = s >= 1
      ? 100
      : Math.max(0, Math.round(((l2Total - l0TintPercent) / Math.max(1, 100 - l0TintPercent)) * 100))
    const l1TabAlpha = isDark ? Math.round(22 + 78 * s) : Math.round(52 + 48 * s)
    const l1RowAlpha = isDark ? Math.round(18 + 82 * s) : Math.round(44 + 56 * s)
    const l3ComposerAlpha = isDark ? Math.round(36 + 64 * s) : Math.round(52 + 48 * s)
    const l3MenuAlpha = Math.round(56 + 30 * s)
    const l3PanelAlpha = isDark ? Math.round(32 + 68 * s) : Math.round(46 + 54 * s)
    const l3PanelCardAlpha = isDark ? Math.round(38 + 62 * s) : Math.round(52 + 48 * s)
    const l3ModalPanelAlpha = s >= 1
      ? 100
      : (isDark ? Math.round(78 + 20 * s) : Math.round(82 + 16 * s))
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
      l3ModalPanelAlpha: input.mode === 'dark' ? 76 : 82,
      terminalAlpha,
      composerBackdropFilter: lowPower ? 'none' : 'blur(12px) saturate(125%)',
      modalBackdropFilter: lowPower ? 'blur(14px) saturate(135%)' : 'blur(22px) saturate(150%)',
      highTranslucency: true,
    }
  }

  const l1TabAlpha = Math.round(22 + 74 * s)
  const l1RowAlpha = Math.round(16 + 72 * s)
  const l2SurfaceAlpha = Math.round((s ** 1.2) * 94)
  const l3ComposerAlpha = Math.round(32 + 64 * s)
  const l3MenuAlpha = Math.round(46 + 38 * s)
  const l3PanelAlpha = Math.round(26 + 70 * s)
  const l3PanelCardAlpha = Math.round(34 + 62 * s)
  const l3ModalPanelAlpha = s >= 1
    ? 100
    : (input.mode === 'dark' ? Math.round(74 + 24 * s) : Math.round(80 + 18 * s))
  return {
    flatChrome: false,
    effectiveSolidity,
    l0TintPercent: 0,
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
    highTranslucency: l2SurfaceAlpha <= 42,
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
  const surfaceSolid = solidColor(base, mode, '--dsh-workspace-surface-bg')
  const tabSolid = solidColor(base, mode, '--dsh-chrome-tab-active-bg')
  const rowSolid = solidColor(base, mode, '--dsh-sidebar-row-selected-bg')
  const composerSolid = solidColor(base, mode, '--dsh-composer-bg')
  const panelSolid = solidColor(base, mode, '--dsh-panel-bg')
  const panelRailSolid = solidColor(base, mode, '--dsh-panel-rail-bg')
  const panelSubtleCandidate = base?.['--dsh-panel-subtle-bg'] ?? base?.['--dsw-alias-bg-module-platform']
  const panelSubtleSolid = panelSubtleCandidate !== undefined
    && panelSubtleCandidate.length > 0
    && !panelSubtleCandidate.includes('color-mix')
    ? panelSubtleCandidate
    : DEEPSEEK_SOLID_SURFACES[mode]['--dsh-panel-subtle-bg']
  const panelCardSolid = solidColor(base, mode, '--dsh-panel-card-bg')
  const bgBaseSolid = solidColor(base, mode, '--dsw-alias-bg-base')
  const layer1Solid = solidColor(base, mode, '--dsw-alias-bg-layer-1')
  const layer2Solid = solidColor(base, mode, '--dsw-alias-bg-layer-2')

  // Single unified L0 frame canvas via --dsw-alias-bg-base; chrome bars stay transparent
  // so rounded workspace insets share one seamless tint without corner seams.
  tokens['--dsh-chrome-topbar-bg'] = 'transparent'
  tokens['--dsh-sidebar-bg'] = 'transparent'
  tokens['--dsw-specific-sidebar-fill'] = 'transparent'
  tokens['--dsh-chrome-tab-active-bg'] = nativeWindowMaterial && s < 0.96 && mode === 'dark'
    ? `rgba(255, 255, 255, ${(m.l1TabAlpha / 320).toFixed(3)})`
    : mixAlpha(tabSolid, m.l1TabAlpha)
  tokens['--dsh-sidebar-row-selected-bg'] = mode === 'dark' && s < 0.96
    ? (transparentLive
        ? 'rgba(255, 255, 255, 0.11)'
        : nativeWindowMaterial
          ? `rgba(255, 255, 255, ${(0.095 + 0.065 * s).toFixed(3)})`
          : `rgba(255, 255, 255, ${(0.095 + 0.055 * s).toFixed(3)})`)
    : (mode === 'light' && transparentLive
        ? 'rgba(255, 255, 255, 0.42)'
        : mixAlpha(rowSolid, m.l1RowAlpha))
  tokens['--dsh-workspace-surface-bg'] = mixAlpha(surfaceSolid, m.l2SurfaceAlpha)
  tokens['--dsh-composer-bg'] = mixAlpha(composerSolid, m.l3ComposerAlpha)
  tokens['--dsh-panel-bg'] = mixAlpha(panelSolid, m.l3PanelAlpha)
  tokens['--dsh-modal-panel-bg'] = mixAlpha(panelSolid, m.l3ModalPanelAlpha)
  tokens['--dsh-panel-rail-bg'] = s >= 1
    ? panelRailSolid
    : mode === 'dark'
      ? (transparentLive ? 'rgba(0, 0, 0, 0.20)' : 'rgba(0, 0, 0, 0.16)')
      : (transparentLive ? 'rgba(15, 23, 42, 0.045)' : 'rgba(15, 23, 42, 0.035)')
  tokens['--dsh-panel-subtle-bg'] = s >= 1
    ? panelSubtleSolid
    : (mode === 'dark' ? 'rgba(255, 255, 255, 0.045)' : 'rgba(15, 23, 42, 0.04)')
  tokens['--dsh-panel-card-bg'] = mixAlpha(panelCardSolid, m.l3PanelCardAlpha)

  // Compatibility alias tokens aligned with the same optical ladder
  tokens['--dsw-alias-bg-base'] = mixAlpha(bgBaseSolid, m.l0TintPercent)
  tokens['--dsw-alias-bg-layer-1'] = mixAlpha(layer1Solid, m.l2SurfaceAlpha)
  tokens['--dsw-alias-bg-layer-2'] = mixAlpha(layer2Solid, m.l3PanelCardAlpha)
  tokens['--dsw-alias-terminal-pane'] = mixAlpha(bgBaseSolid, m.terminalAlpha)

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
      tokens['--dsh-sidebar-row-selected-shadow'] = '0 2px 8px rgba(0, 0, 0, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.10)'
      tokens['--dsh-workspace-surface-border'] = 'rgba(255, 255, 255, 0.14)'
      tokens['--dsh-workspace-surface-shadow'] = '0 8px 28px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.14)'
      tokens['--dsh-composer-border'] = 'rgba(255, 255, 255, 0.16)'
      tokens['--dsh-composer-shadow'] = '0 10px 28px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.16)'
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
      tokens['--dsh-workspace-surface-shadow'] = '0 6px 22px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.90)'
      tokens['--dsh-composer-border'] = 'rgba(15, 23, 42, 0.12)'
      tokens['--dsh-composer-shadow'] = '0 8px 24px rgba(17, 20, 26, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.92)'
      if (base?.['--dsh-bubble-user-bg'] === undefined) {
        tokens['--dsh-bubble-user-bg'] = 'rgba(230, 240, 255, 0.88)'
        tokens['--dsh-bubble-user-border'] = 'rgba(21, 87, 240, 0.22)'
      }
    }
  }

  return tokens
}
