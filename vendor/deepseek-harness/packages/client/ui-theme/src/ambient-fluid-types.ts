/**
 * Shared types, constants, resolution/speed math, and palette normalization
 * for the Wisle ambient fluid backdrop engine (Prototype v2).
 */

/** Read low-power GPU hint directly from the desktop bridge without a module cycle. */
export function isLowPowerGpu(): boolean {
  const desktop = (globalThis as { dshDesktop?: { renderHints?: { lowPowerGpu?: unknown } } }).dshDesktop
  return desktop?.renderHints?.lowPowerGpu === true
}

/** Lowest ambient-gradient speed percent the settings slider accepts. */
export const MIN_BACKGROUND_EFFECT_SPEED = 20
/** Highest ambient-gradient speed percent the settings slider accepts. */
export const MAX_BACKGROUND_EFFECT_SPEED = 300
/** Speed percent whose divisor is exactly 1: the authored durations. */
export const NEUTRAL_BACKGROUND_EFFECT_SPEED = 100
/** Default ambient-gradient speed percent. */
export const DEFAULT_BACKGROUND_EFFECT_SPEED = 190

/** Base 16:9 width of the DPR-decoupled ambient fluid render buffer. */
export const GRADIENT_BASE_WIDTH = 480
/** Base 16:9 height of the DPR-decoupled ambient fluid render buffer. */
export const GRADIENT_BASE_HEIGHT = 270
/** Hard pixel budget for the standard GPU ambient fluid buffer (`<= 131,072 px`). */
export const GRADIENT_MAX_PIXELS = 131_072
/** Pixel budget for low-power GPUs and the zero-filter Canvas2D fallback (`<= 57,600 px`). */
export const GRADIENT_LOW_POWER_MAX_PIXELS = 57_600
/** Compact pixel budget for the settings modal preview (`<= 46,080 px`). */
export const GRADIENT_PREVIEW_MAX_PIXELS = 46_080

/** Active frame pacing interval (30 FPS) for silky timer-gated VSync rAF. */
export const GRADIENT_STEP_MS = 1000 / 30
/** Reduced frame pacing interval (15 FPS) on integrated / low-power GPUs and Canvas2D. */
export const GRADIENT_LOW_POWER_STEP_MS = 1000 / 15
/** Calm warm micro-drift frame pacing interval (15 FPS) for the Claude skin. */
export const GRADIENT_CLAUDE_STEP_MS = 1000 / 15
/** Throttled frame pacing interval (12 FPS) while typing or streaming chat output. */
export const GRADIENT_BUSY_STEP_MS = 1000 / 12

/** Exponential velocity-decay duration (ms) after window blur before 0-rAF sleep. */
export const GRADIENT_BLUR_DECAY_MS = 1200
/** Export alias matching legacy symbol name; reflects the smooth blur decay window. */
export const GRADIENT_BLUR_PAUSE_MS = GRADIENT_BLUR_DECAY_MS
/** Ease-out cubic velocity ramp duration (ms) when the window regains focus. */
export const GRADIENT_FOCUS_RAMP_MS = 600

/** Initial shader phase (seconds) producing a balanced, vivid spread on frame 0. */
export const GRADIENT_INITIAL_TIME_SEC = 3.6

/** Lowest bloom count the ambient gradient paints. */
export const MIN_BACKGROUND_EFFECT_COUNT = 1
/** Highest bloom count; the authored set is five blooms. */
export const MAX_BACKGROUND_EFFECT_COUNT = 5
/** Default ambient-gradient bloom count. */
export const DEFAULT_BACKGROUND_EFFECT_COUNT = MAX_BACKGROUND_EFFECT_COUNT

/** Bloom shapes the ambient gradient can paint (`data-variant` on `#dsh-gradient`). */
export const BACKGROUND_EFFECT_VARIANTS = ['orbs', 'aurora', 'chaos', 'rays'] as const
/** Default bloom shape. */
export const DEFAULT_BACKGROUND_EFFECT_VARIANT = 'orbs'
/** Color slots a stored override may fill: base start, base end, blooms 1–5. */
export const BACKGROUND_EFFECT_COLOR_SLOTS = 7

/** Canonical root backdrop attribute (mirrors `BACKDROP_ATTR` without a module cycle). */
export const BACKDROP_ATTR_NAME = 'data-dsh-backdrop'
/** Root attribute flipped on while Minimal mode is active. */
export const MINIMAL_ATTR_NAME = 'data-dsh-minimal'
/** Root attribute carrying the active presentation skin (`codex`, `claude`, or absent). */
export const SKIN_ATTR_NAME = 'data-dsh-skin'
/** Root attribute carrying the active theme family id (`deepseek`, `amber`, `celadon`, …). */
export const THEME_ATTR_NAME = 'data-dsh-theme'
/** Root attribute the desktop shell sets while its window is minimized or hidden. */
export const WINDOW_HIDDEN_ATTR = 'data-dshd-window-hidden'

/** Theme token names backing the seven ambient-gradient color slots. */
export const GRADIENT_THEME_TOKENS = [
  '--dsw-specific-gradient-start',
  '--dsw-specific-gradient-end',
  '--dsw-specific-gradient-1',
  '--dsw-specific-gradient-2',
  '--dsw-specific-gradient-3',
  '--dsw-specific-gradient-4',
  '--dsw-specific-gradient-5',
] as const

/**
 * Calibrated DeepSeek ambient gradient stops matching `design-platform.css`
 * (`body` and `body[data-ds-dark-theme]`), used so synchronous snapshot updates
 * switching back to DeepSeek never sample stale inline tokens from the previous family.
 */
export const DEEPSEEK_GRADIENT_TOKENS = Object.freeze({
  light: Object.freeze({
    '--dsw-specific-gradient-start': '#edf3fe',
    '--dsw-specific-gradient-end': '#dbeafe',
    '--dsw-specific-gradient-1': '#34d399',
    '--dsw-specific-gradient-2': '#60a5fa',
    '--dsw-specific-gradient-3': '#a78bfa',
    '--dsw-specific-gradient-4': '#4ade80',
    '--dsw-specific-gradient-5': '#38bdf8',
  }),
  dark: Object.freeze({
    '--dsw-specific-gradient-start': '#283142',
    '--dsw-specific-gradient-end': '#172554',
    '--dsw-specific-gradient-1': '#4176e6',
    '--dsw-specific-gradient-2': '#2563eb',
    '--dsw-specific-gradient-3': '#5686fe',
    '--dsw-specific-gradient-4': '#22c55e',
    '--dsw-specific-gradient-5': '#f59e0b',
  }),
})

const EFFECT_COLOR = /^#[0-9a-f]{6}$/i

export type GradientVariant = (typeof BACKGROUND_EFFECT_VARIANTS)[number]
export type Rgb01 = readonly [number, number, number]
export type GradientPaletteSlots = readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01]

export interface GradientPalette {
  readonly isDark: boolean
  readonly slots: GradientPaletteSlots
}

export interface GradientConfigState {
  readonly variant: GradientVariant
  readonly count: number
  readonly speed: number
  readonly customColors: readonly string[]
  /** Resolved palette half from the active snapshot so palette updates never lag behind DOM writes. */
  readonly isDark?: boolean | undefined
  /** Active presentation skin (`'default' | 'codex' | 'claude'`) passed synchronously from ThemeSnapshot. */
  readonly skin?: string | undefined
  /** Active theme's `--dsw-specific-gradient-*` stops passed synchronously from ThemeSnapshot. */
  readonly themeTokens?: Readonly<Record<string, string>> | undefined
}

export interface BackgroundEffectPreview {
  readonly preset: 'default' | 'aurora' | 'sunset' | 'ocean' | 'sakura' | 'custom'
  readonly colors: readonly string[]
  readonly speed: number
  readonly count: number
  readonly variant: GradientVariant
}

export interface AmbientFluidOptions {
  /** Override max pixel budget (default {@link GRADIENT_MAX_PIXELS}). */
  readonly maxPixels?: number
  /** Override target frame step in ms. */
  readonly stepMs?: number
  /** Preview mode ignores document backdrop/blur gates and renders inside its own container. */
  readonly preview?: boolean
  /** Canvas element id preserved when replacing a WebGL-tainted node. */
  readonly canvasId?: string
}

export interface AmbientFluidRenderer {
  readonly canvas: HTMLCanvasElement
  update(config: GradientConfigState): void
  destroy(): void
}

export interface GradientBackend {
  readonly kind: 'webgl2' | 'webgl' | '2d'
  render(
    timeSec: number,
    width: number,
    height: number,
    config: GradientConfigState,
    palette: GradientPalette,
    intensity: number,
  ): void
  dispose(): void
}

export const VARIANT_INDEX: Record<GradientVariant, number> = {
  orbs: 0,
  aurora: 1,
  chaos: 2,
  rays: 3,
}

/**
 * Perceptual flow speed curve matching v0.3.17 at 100%/190% while expanding
 * the dynamic range across 20%..300% (`0.2..3.0` normalized speed).
 */
export function computeAmbientSpeedRate(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return 0
  return Math.max(0.2, speed) ** 1.22
}

/**
 * Compute the DPR-decoupled buffer dimensions for the ambient fluid canvas.
 * Returns `480×270` at 16:9 under the default budget and strictly enforces
 * `width * height <= maxPixels` across any viewport aspect ratio.
 * @param cssWidth - container width in CSS px.
 * @param cssHeight - container height in CSS px.
 * @param maxPixels - pixel ceiling (defaults to {@link GRADIENT_MAX_PIXELS}).
 * @returns integer buffer dimensions.
 */
export function computeGradientBufferSize(
  cssWidth: number,
  cssHeight: number,
  maxPixels = GRADIENT_MAX_PIXELS,
): { width: number; height: number } {
  const defaultArea = Math.min(maxPixels, GRADIENT_BASE_WIDTH * GRADIENT_BASE_HEIGHT)
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    if (maxPixels >= GRADIENT_BASE_WIDTH * GRADIENT_BASE_HEIGHT) {
      return { width: GRADIENT_BASE_WIDTH, height: GRADIENT_BASE_HEIGHT }
    }
    const aspect = 16 / 9
    let width = Math.max(32, Math.round(Math.sqrt(defaultArea * aspect)))
    let height = Math.max(18, Math.round(width / aspect))
    while (width * height > maxPixels) {
      if (width >= height) width -= 1
      else height -= 1
    }
    return { width, height }
  }
  const aspect = Math.min(4, Math.max(0.25, cssWidth / cssHeight))
  const targetArea = Math.min(maxPixels, Math.max(defaultArea, Math.round(defaultArea * (aspect > 2 ? 1.15 : 1))))
  const rawW = Math.sqrt(targetArea * aspect)
  const rawH = rawW / aspect
  let width = Math.max(32, Math.round(rawW))
  let height = Math.max(18, Math.round(rawH))
  while (width * height > maxPixels) {
    if (width >= height) width -= 1
    else height -= 1
  }
  return { width, height }
}

/** Clamp an ambient-gradient speed percent into the slider range. */
export function clampBackgroundEffectSpeed(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BACKGROUND_EFFECT_SPEED
  return Math.min(MAX_BACKGROUND_EFFECT_SPEED, Math.max(MIN_BACKGROUND_EFFECT_SPEED, Math.round(value)))
}

/** Clamp an ambient-gradient bloom count into the authored range. */
export function clampBackgroundEffectCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BACKGROUND_EFFECT_COUNT
  return Math.min(MAX_BACKGROUND_EFFECT_COUNT, Math.max(MIN_BACKGROUND_EFFECT_COUNT, Math.round(value)))
}

/** Whether a slot value is a usable `#rrggbb` color override. */
export function isBackgroundEffectColor(value: unknown): value is string {
  return typeof value === 'string' && EFFECT_COLOR.test(value.trim())
}

/**
 * Keep at most the authored color slots; each entry is a lowercase `#rrggbb`
 * or `''` (the theme token paints that slot). Trailing empty slots are dropped.
 */
export function sanitizeBackgroundEffectColors(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const slots: string[] = []
  for (const raw of values.slice(0, BACKGROUND_EFFECT_COLOR_SLOTS)) {
    slots.push(isBackgroundEffectColor(raw) ? raw.trim().toLowerCase() : '')
  }
  while (slots.length > 0 && slots[slots.length - 1] === '') slots.pop()
  return slots
}

/** Fallback palettes used ONLY when CSS tokens are unavailable (e.g., jsdom / detached tests). */
const FALLBACK_LIGHT_PALETTE: GradientPaletteSlots = [
  [237 / 255, 243 / 255, 254 / 255], // #EDF3FE (v0.3.17 DeepSeek Light base start)
  [219 / 255, 234 / 255, 254 / 255], // #DBEAFE (v0.3.17 DeepSeek Light base end)
  [52 / 255, 211 / 255, 153 / 255],  // #34D399
  [96 / 255, 165 / 255, 250 / 255],  // #60A5FA
  [167 / 255, 139 / 255, 250 / 255], // #A78BFA
  [74 / 255, 222 / 255, 128 / 255],  // #4ADE80
  [56 / 255, 189 / 255, 248 / 255],  // #38BDF8
]

const FALLBACK_DARK_PALETTE: GradientPaletteSlots = [
  [40 / 255, 49 / 255, 66 / 255],    // #283142 (v0.3.17 DeepSeek Dark base start)
  [23 / 255, 37 / 255, 84 / 255],    // #172554 (v0.3.17 DeepSeek Dark base end)
  [65 / 255, 118 / 255, 230 / 255],  // #4176E6
  [37 / 255, 99 / 255, 235 / 255],   // #2563EB
  [86 / 255, 134 / 255, 254 / 255],  // #5686FE
  [34 / 255, 197 / 255, 94 / 255],   // #22C55E
  [245 / 255, 158 / 255, 11 / 255],  // #F59E0B
]

const FALLBACK_CLAUDE_LIGHT_PALETTE: GradientPaletteSlots = [
  [244 / 255, 238 / 255, 227 / 255], // #F4EEE3
  [247 / 255, 242 / 255, 232 / 255], // #F7F2E8
  [217 / 255, 119 / 255, 87 / 255],  // #D97757
  [212 / 255, 165 / 255, 116 / 255], // #D4A574
  [229 / 255, 152 / 255, 102 / 255], // #E59866
  [201 / 255, 100 / 255, 66 / 255],  // #C96442
  [223 / 255, 185 / 255, 138 / 255], // #DFB98A
]

const FALLBACK_CLAUDE_DARK_PALETTE: GradientPaletteSlots = [
  [25 / 255, 23 / 255, 21 / 255],    // #191715
  [29 / 255, 26 / 255, 23 / 255],    // #1D1A17
  [217 / 255, 119 / 255, 87 / 255],  // #D97757
  [184 / 255, 138 / 255, 94 / 255],  // #B88A5E
  [201 / 255, 100 / 255, 66 / 255],  // #C96442
  [158 / 255, 118 / 255, 82 / 255],  // #9E7652
  [196 / 255, 112 / 255, 78 / 255],  // #C4704E
]

/**
 * Pure JS parser turning `#rgb`, `#rrggbb`, `#rgba`, `#rrggbbaa`, `rgb(...)`, or `rgba(...)`
 * into normalized `[0..1, 0..1, 0..1]` RGB channels without allocating any offscreen canvas.
 */
export function parseCssColorRgb01(raw: string): Rgb01 | null {
  const input = raw.trim().toLowerCase()
  if (input.length === 0 || input === 'transparent' || input === 'none') return null
  if (input.startsWith('#')) {
    const hex = input.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const h0 = hex.charAt(0)
      const h1 = hex.charAt(1)
      const h2 = hex.charAt(2)
      const r = Number.parseInt(h0 + h0, 16)
      const g = Number.parseInt(h1 + h1, 16)
      const b = Number.parseInt(h2 + h2, 16)
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
      return [r / 255, g / 255, b / 255]
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
      return [r / 255, g / 255, b / 255]
    }
    return null
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(input)
  if (rgbMatch === null) return null
  const parseChan = (token: string): number => {
    if (token.endsWith('%')) {
      const pct = Number.parseFloat(token.slice(0, -1))
      return Math.min(1, Math.max(0, pct / 100))
    }
    return Math.min(1, Math.max(0, Number.parseFloat(token) / 255))
  }
  const [, c1 = '', c2 = '', c3 = ''] = rgbMatch
  const r = parseChan(c1)
  const g = parseChan(c2)
  const b = parseChan(c3)
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
  return [r, g, b]
}

function resolveThemeTokenRgb(style: CSSStyleDeclaration | null, tokenName: string): Rgb01 | null {
  if (style === null) return null
  let value = style.getPropertyValue(tokenName).trim()
  for (let hop = 0; hop < 4; hop += 1) {
    const inner = /^var\(\s*(--[\w-]+)\s*(?:,[^)]+)?\)$/.exec(value)?.[1]
    if (inner === undefined) break
    value = style.getPropertyValue(inner).trim()
  }
  return parseCssColorRgb01(value)
}

/** Resolve the effective presentation skin from snapshot config or root attribute. */
export function resolveEffectiveSkin(skin: string | undefined): string {
  if (skin !== undefined) return skin === 'default' ? '' : skin
  return document.documentElement.getAttribute(SKIN_ATTR_NAME) ?? ''
}

function defaultFallbackPalette(skin: string, isDark: boolean): GradientPaletteSlots {
  if (skin === 'claude') {
    return isDark ? FALLBACK_CLAUDE_DARK_PALETTE : FALLBACK_CLAUDE_LIGHT_PALETTE
  }
  return isDark ? FALLBACK_DARK_PALETTE : FALLBACK_LIGHT_PALETTE
}

/**
 * Resolve the 7-slot ambient fluid palette directly from calibrated theme CSS
 * tokens + user color overrides. Called ONLY on config/theme transitions —
 * never inside the rAF render loop.
 */
export function resolveGradientPalette(
  config: Pick<GradientConfigState, 'customColors' | 'isDark' | 'skin' | 'themeTokens'>,
): GradientPalette {
  const body = document.body
  const isDark = config.isDark ?? body.hasAttribute('data-ds-dark-theme')
  const skin = resolveEffectiveSkin(config.skin)
  const defaults = defaultFallbackPalette(skin, isDark)
  const bodyStyle = typeof getComputedStyle === 'function' ? getComputedStyle(body) : null

  const resolveSlot = (index: 0 | 1 | 2 | 3 | 4 | 5 | 6): Rgb01 => {
    const override = config.customColors[index] ?? ''
    if (override !== '') {
      const parsed = parseCssColorRgb01(override)
      if (parsed !== null) return parsed
    }
    const tokenName = GRADIENT_THEME_TOKENS[index]
    const snapshotRaw = config.themeTokens?.[tokenName]
    if (snapshotRaw !== undefined) {
      const snapshotColor = parseCssColorRgb01(snapshotRaw)
      if (snapshotColor !== null) return snapshotColor
    }
    const tokenColor = resolveThemeTokenRgb(bodyStyle, tokenName)
    if (tokenColor !== null) return tokenColor
    return defaults[index]
  }

  return {
    isDark,
    slots: [
      resolveSlot(0),
      resolveSlot(1),
      resolveSlot(2),
      resolveSlot(3),
      resolveSlot(4),
      resolveSlot(5),
      resolveSlot(6),
    ],
  }
}

/** Structural equality check for two resolved gradient palettes. */
export function sameGradientPalette(left: GradientPalette, right: GradientPalette): boolean {
  if (left.isDark !== right.isDark) return false
  for (let i = 0; i < left.slots.length; i += 1) {
    const a = left.slots[i]
    const b = right.slots[i]
    if (a === undefined || b === undefined) return false
    if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) return false
  }
  return true
}
