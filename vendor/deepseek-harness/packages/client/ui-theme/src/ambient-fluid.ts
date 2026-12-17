/**
 * Next-generation ambient fluid backdrop engine (WebGL2 / WebGL1 + Canvas2D fallback).
 *
 * Renders DPR-decoupled 288×162 (<= 57,600 px) analytical fluid shaders at 30 FPS
 * (20 FPS on low-power GPUs, 15 FPS warm candlelit micro-drift on Claude skin)
 * with linear-light order-independent volumetric accumulation, soft-knee WCAG
 * perceptual luminance clamping, Jimenez Interleaved Gradient Noise triangular-PDF
 * dithering, 2-octave harmonic domain warping across all 4 variants, and smooth
 * 1200ms focus/blur inertial velocity damping down to 0 rAF / 0 timers.
 *
 * Shared by both the full-window `#dsh-gradient-canvas` backdrop and the
 * Settings scheme-picker `#dsh-gradient-preview` canvas for 100% WYSIWYG parity.
 */

/** Read low-power GPU hint directly from the desktop bridge without a module cycle. */
function isLowPowerGpu(): boolean {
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
export const GRADIENT_BASE_WIDTH = 288
/** Base 16:9 height of the DPR-decoupled ambient fluid render buffer. */
export const GRADIENT_BASE_HEIGHT = 162
/** Hard pixel budget for the ambient fluid buffer (`320 * 180 = 57,600 px`). */
export const GRADIENT_MAX_PIXELS = 57_600
/** Compact pixel budget for the settings modal preview (`192 * 108 = 20,736 px`). */
export const GRADIENT_PREVIEW_MAX_PIXELS = 20_736

/** Active frame pacing interval (24 FPS) for silky timer-gated VSync rAF. */
export const GRADIENT_STEP_MS = 1000 / 24
/** Reduced frame pacing interval (15 FPS) on integrated / low-power GPUs. */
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
const BACKDROP_ATTR_NAME = 'data-dsh-backdrop'
/** Root attribute flipped on while Minimal mode is active. */
const MINIMAL_ATTR_NAME = 'data-dsh-minimal'
/** Root attribute carrying the active presentation skin (`codex`, `claude`, or absent). */
const SKIN_ATTR_NAME = 'data-dsh-skin'
/** Root attribute carrying the active theme family id (`deepseek`, `amber`, `celadon`, …). */
const THEME_ATTR_NAME = 'data-dsh-theme'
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
type Rgb01 = readonly [number, number, number]

interface GradientPalette {
  readonly isDark: boolean
  readonly slots: readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01]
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

/**
 * Compute the DPR-decoupled buffer dimensions for the ambient fluid canvas.
 * Returns `288×162` at 16:9 under the default budget and strictly enforces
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
    const w = Math.max(32, Math.round(Math.sqrt(defaultArea * aspect)))
    const h = Math.max(18, Math.round(w / aspect))
    return { width: w, height: h }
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
const FALLBACK_LIGHT_PALETTE: readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01] = [
  [237 / 255, 243 / 255, 254 / 255], // #EDF3FE (v0.3.17 DeepSeek Light base start)
  [219 / 255, 234 / 255, 254 / 255], // #DBEAFE (v0.3.17 DeepSeek Light base end)
  [52 / 255, 211 / 255, 153 / 255],  // #34D399
  [96 / 255, 165 / 255, 250 / 255],  // #60A5FA
  [167 / 255, 139 / 255, 250 / 255], // #A78BFA
  [74 / 255, 222 / 255, 128 / 255],  // #4ADE80
  [56 / 255, 189 / 255, 248 / 255],  // #38BDF8
]

const FALLBACK_DARK_PALETTE: readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01] = [
  [40 / 255, 49 / 255, 66 / 255],    // #283142 (v0.3.17 DeepSeek Dark base start)
  [23 / 255, 37 / 255, 84 / 255],    // #172554 (v0.3.17 DeepSeek Dark base end)
  [65 / 255, 118 / 255, 230 / 255],  // #4176E6
  [37 / 255, 99 / 255, 235 / 255],   // #2563EB
  [86 / 255, 134 / 255, 254 / 255],  // #5686FE
  [34 / 255, 197 / 255, 94 / 255],   // #22C55E
  [245 / 255, 158 / 255, 11 / 255],  // #F59E0B
]

const FALLBACK_CLAUDE_LIGHT_PALETTE: readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01] = [
  [244 / 255, 238 / 255, 227 / 255], // #F4EEE3
  [247 / 255, 242 / 255, 232 / 255], // #F7F2E8
  [217 / 255, 119 / 255, 87 / 255],  // #D97757
  [212 / 255, 165 / 255, 116 / 255], // #D4A574
  [229 / 255, 152 / 255, 102 / 255], // #E59866
  [201 / 255, 100 / 255, 66 / 255],  // #C96442
  [223 / 255, 185 / 255, 138 / 255], // #DFB98A
]

const FALLBACK_CLAUDE_DARK_PALETTE: readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01] = [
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
function parseCssColorRgb01(raw: string): Rgb01 | null {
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

/**
 * Resolve the 7-slot ambient fluid palette directly from calibrated theme CSS
 * tokens (zero legacy blacklist) + user color overrides. Called ONLY on
 * config/theme transitions — never inside the rAF render loop.
 */
function resolveEffectiveSkin(skin: string | undefined): string {
  if (skin !== undefined) return skin === 'default' ? '' : skin
  return document.documentElement.getAttribute(SKIN_ATTR_NAME) ?? ''
}

function resolveGradientPalette(
  config: Pick<GradientConfigState, 'customColors' | 'isDark' | 'skin' | 'themeTokens'>,
): GradientPalette {
  const body = document.body
  const isDark = config.isDark ?? body.hasAttribute('data-ds-dark-theme')
  const skin = resolveEffectiveSkin(config.skin)
  const defaults = skin === 'claude'
    ? (isDark ? FALLBACK_CLAUDE_DARK_PALETTE : FALLBACK_CLAUDE_LIGHT_PALETTE)
    : (isDark ? FALLBACK_DARK_PALETTE : FALLBACK_LIGHT_PALETTE)
  const bodyStyle = typeof getComputedStyle === 'function' ? getComputedStyle(body) : null
  const resolved: Rgb01[] = []
  for (let i = 0; i < BACKGROUND_EFFECT_COLOR_SLOTS; i += 1) {
    const fallback = defaults[i] ?? FALLBACK_LIGHT_PALETTE[0]
    const override = config.customColors[i] ?? ''
    if (override !== '') {
      const parsed = parseCssColorRgb01(override)
      if (parsed !== null) {
        resolved.push(parsed)
        continue
      }
    }
    const tokenName = GRADIENT_THEME_TOKENS[i]
    const snapshotRaw = tokenName === undefined ? undefined : config.themeTokens?.[tokenName]
    const snapshotColor = snapshotRaw === undefined ? null : parseCssColorRgb01(snapshotRaw)
    if (snapshotColor !== null) {
      resolved.push(snapshotColor)
      continue
    }
    const tokenColor = tokenName === undefined ? null : resolveThemeTokenRgb(bodyStyle, tokenName)
    if (tokenColor !== null) {
      resolved.push(tokenColor)
    } else {
      resolved.push(fallback)
    }
  }
  return {
    isDark,
    slots: resolved as unknown as readonly [Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01, Rgb01],
  }
}

const VARIANT_INDEX: Record<GradientVariant, number> = {
  orbs: 0,
  aurora: 1,
  chaos: 2,
  rays: 3,
}

const FLUID_VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

const FLUID_FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

varying vec2 v_uv;
uniform float u_time;
uniform vec2 u_resolution;
uniform float u_variant;
uniform float u_count;
uniform float u_isDark;
uniform float u_intensity;
uniform vec3 u_baseStart;
uniform vec3 u_baseEnd;
uniform vec3 u_bloom0;
uniform vec3 u_bloom1;
uniform vec3 u_bloom2;
uniform vec3 u_bloom3;
uniform vec3 u_bloom4;

const float TAU = 6.28318530718;

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

// Jimenez Interleaved Gradient Noise (IGN) with triangular PDF distribution
// for blue-noise-grade 8-bit de-banding at zero texture lookup cost.
float ign(vec2 p) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(p, magic.xy)));
}

// Lightweight 2-octave harmonic domain warp (4 trig ops) turning geometric
// blobs into silk fluid filaments.
vec2 warpPos(vec2 p, float t, float amp) {
  vec2 w1 = vec2(sin(p.y * 2.1 + t * 0.35), cos(p.x * 1.9 - t * 0.28));
  vec2 w2 = vec2(cos((p.x + p.y) * 3.2 - t * 0.22), sin((p.x - p.y) * 2.9 + t * 0.19));
  return p + amp * (w1 * 0.72 + w2 * 0.28);
}

float evalOrbs(int idx, vec2 p, float aspect, float t) {
  vec2 q = warpPos(p, t, 0.065);
  vec2 c = vec2(0.0);
  float ecc = 1.0;
  float rot = 0.0;
  float coreS = 0.26;
  float haloS = 0.56;
  if (idx == 0) {
    float a = t * (TAU / 28.0);
    c = vec2(-0.24 * aspect + 0.10 * aspect * cos(a * 0.5), -0.14 + 0.24 * sin(a));
    ecc = 1.0 + 0.18 * sin(a + 0.4);
    rot = a * 0.35;
    coreS = 0.27;
    haloS = 0.58;
  } else if (idx == 1) {
    float a = -t * (TAU / 21.0) + 0.9;
    c = vec2(0.24 * aspect + 0.18 * cos(a), 0.16 + 0.18 * sin(a));
    ecc = 0.92 + 0.20 * cos(a * 0.7);
    rot = -a * 0.4;
    coreS = 0.25;
    haloS = 0.54;
  } else if (idx == 2) {
    float a = t * (TAU / 38.0) + 1.8;
    c = vec2(0.14 * aspect + 0.22 * cos(a), -0.18 + 0.20 * sin(a));
    ecc = 1.08 + 0.14 * sin(a * 1.3);
    rot = a * 0.25;
    coreS = 0.28;
    haloS = 0.60;
  } else if (idx == 3) {
    float a = t * (TAU / 34.0) + 0.7;
    c = vec2(-0.14 * aspect + 0.28 * aspect * sin(a), 0.22 + 0.10 * cos(a * 1.2));
    ecc = 0.88 + 0.18 * sin(a);
    rot = -a * 0.3;
    coreS = 0.26;
    haloS = 0.56;
  } else {
    float a = t * (TAU / 25.0) + 2.6;
    c = vec2(0.03 * aspect + 0.21 * cos(a), -0.02 + 0.16 * sin(a));
    ecc = 1.05 + 0.16 * cos(a * 1.1);
    rot = a * 0.5;
    coreS = 0.24;
    haloS = 0.52;
  }
  vec2 d = q - c;
  float cr = cos(rot);
  float sr = sin(rot);
  vec2 rd = vec2(d.x * cr - d.y * sr, d.x * sr + d.y * cr);
  rd.x /= ecc;
  rd.y *= ecc;
  float r2 = dot(rd, rd);
  float core = exp(-r2 / (2.0 * coreS * coreS));
  float halo = exp(-r2 / (2.0 * haloS * haloS));
  return 0.62 * core + 0.38 * halo;
}

float evalAurora(int idx, vec2 uv, float t) {
  float baseY = 0.36;
  float period = 36.0;
  float dir = 1.0;
  float phase = 0.0;
  if (idx == 0) { baseY = 0.34; period = 34.0; dir = 1.0; phase = 0.0; }
  else if (idx == 1) { baseY = 0.54; period = 42.0; dir = -1.0; phase = 1.4; }
  else if (idx == 2) { baseY = 0.25; period = 28.0; dir = 1.0; phase = 2.7; }
  else if (idx == 3) { baseY = 0.68; period = 46.0; dir = -1.0; phase = 4.1; }
  else { baseY = 0.46; period = 38.0; dir = 1.0; phase = 5.2; }

  float phi = t * (TAU / period) * dir + phase;
  float drift = 0.5 + 0.28 * sin(phi * 0.85);
  float ribbonY = baseY
    + 0.09 * sin(uv.x * 2.4 + phi)
    + 0.045 * sin(uv.x * 5.1 - phi * 1.3 + float(idx) * 0.7);
  float dy = uv.y - ribbonY;
  // Asymmetric geomagnetic curtain: crisp luminous lower rim, soft upward ethereal trail.
  float spread = dy < 0.0 ? 2.6 : 5.4;
  float curtain = exp(-dy * dy * spread * spread);
  float haloCurtain = exp(-dy * dy * 1.9 * 1.9);
  float dx = (uv.x - drift) * 0.82;
  float envX = exp(-dx * dx * 1.6);
  float shimmer = 0.84 + 0.16 * sin(uv.x * 11.0 + phi * 1.7 + dy * 4.0);
  return (0.62 * curtain + 0.38 * haloCurtain) * envX * shimmer * 0.92;
}

float evalChaos(int idx, vec2 p, float aspect, float t) {
  // Dual drifting attractors creating a smooth swirl vortex field.
  vec2 a1 = vec2(-0.26 * aspect * cos(t * 0.19), 0.18 * sin(t * 0.23));
  vec2 a2 = vec2(0.28 * aspect * sin(t * 0.17), -0.20 * cos(t * 0.21));
  vec2 d1 = p - a1;
  vec2 d2 = p - a2;
  float ang1 = 0.42 * exp(-dot(d1, d1) * 2.2);
  float ang2 = -0.38 * exp(-dot(d2, d2) * 2.0);
  float ang = ang1 + ang2;
  float cs = cos(ang);
  float sn = sin(ang);
  vec2 q = warpPos(vec2(p.x * cs - p.y * sn, p.x * sn + p.y * cs), t * 1.25, 0.08);

  float fx = TAU / 14.0;
  float fy = TAU / 11.0;
  float px = 0.0;
  float py = 0.8;
  float ps = 0.2;
  if (idx == 0) { fx = TAU / 14.0; fy = TAU / 11.0; px = 0.0; py = 0.8; ps = 0.2; }
  else if (idx == 1) { fx = -TAU / 18.0; fy = TAU / 15.0; px = 1.3; py = 2.1; ps = 1.5; }
  else if (idx == 2) { fx = TAU / 11.0; fy = -TAU / 13.0; px = 2.6; py = 0.4; ps = 2.8; }
  else if (idx == 3) { fx = -TAU / 16.0; fy = -TAU / 12.0; px = 3.9; py = 3.2; ps = 4.1; }
  else { fx = TAU / 13.0; fy = TAU / 17.0; px = 5.1; py = 1.7; ps = 5.4; }
  vec2 c = vec2(0.32 * aspect * sin(t * fx + px), 0.30 * cos(t * fy + py));
  float coreS = 0.21 + 0.06 * sin(t * 0.55 + ps);
  float haloS = coreS * 2.1;
  vec2 d = q - c;
  float r2 = dot(d, d);
  return (0.62 * exp(-r2 / (2.0 * coreS * coreS)) + 0.38 * exp(-r2 / (2.0 * haloS * haloS))) * 0.96;
}

float evalRays(int idx, vec2 p, float aspect, float t) {
  vec2 origin = vec2(
    -0.28 * aspect + 0.08 * aspect * sin(t * 0.16),
    -0.36 + 0.06 * cos(t * 0.13)
  );
  vec2 rel = warpPos(p, t * 0.8, 0.045) - origin;
  float ang = atan(rel.y, rel.x);
  float dist = length(rel);

  float baseAng = 0.2;
  float period = 30.0;
  float dir = 1.0;
  if (idx == 0) { baseAng = 0.18; period = 28.0; dir = 1.0; }
  else if (idx == 1) { baseAng = 0.68; period = 36.0; dir = -1.0; }
  else if (idx == 2) { baseAng = 1.15; period = 24.0; dir = 1.0; }
  else if (idx == 3) { baseAng = -0.25; period = 34.0; dir = -1.0; }
  else { baseAng = 0.45; period = 32.0; dir = 1.0; }

  float sway = baseAng + 0.42 * sin(t * (TAU / period) * dir + float(idx) * 1.1);
  float cosDelta = max(0.0, 0.5 + 0.5 * cos(ang - sway));
  float coreLobe = pow(cosDelta, 6.0);
  float haloLobe = pow(cosDelta, 2.5);
  float atten = 1.0 / (1.0 + dist * dist * 1.35);
  float scatter = smoothstep(0.02, 0.22, dist) * exp(-dist * 0.52);
  float sourceGlow = exp(-dist * dist * 7.5) * 0.35;
  return ((0.62 * coreLobe + 0.38 * haloLobe) * scatter * atten + sourceGlow) * 1.08;
}

float evalBloom(int idx, vec2 uv, vec2 p, float aspect, float t) {
  if (u_variant < 0.5) return evalOrbs(idx, p, aspect, t);
  if (u_variant < 1.5) return evalAurora(idx, uv, t);
  if (u_variant < 2.5) return evalChaos(idx, p, aspect, t);
  return evalRays(idx, p, aspect, t);
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = vec2((uv.x - 0.5) * aspect, uv.y - 0.5);

  float gradT = clamp(uv.x * 0.6428 + (1.0 - uv.y) * 0.7660, 0.0, 1.0);
  vec3 baseLin = mix(srgbToLinear(u_baseStart), srgbToLinear(u_baseEnd), smoothstep(0.0, 1.0, gradT));

  // Order-independent linear-light volumetric bloom accumulation.
  float totalW = 0.0;
  vec3 accumC = vec3(0.0);

  if (u_count >= 1.0) {
    float w = evalBloom(0, uv, p, aspect, u_time);
    totalW += w;
    accumC += w * srgbToLinear(u_bloom0);
  }
  if (u_count >= 2.0) {
    float w = evalBloom(1, uv, p, aspect, u_time);
    totalW += w;
    accumC += w * srgbToLinear(u_bloom1);
  }
  if (u_count >= 3.0) {
    float w = evalBloom(2, uv, p, aspect, u_time);
    totalW += w;
    accumC += w * srgbToLinear(u_bloom2);
  }
  if (u_count >= 4.0) {
    float w = evalBloom(3, uv, p, aspect, u_time);
    totalW += w;
    accumC += w * srgbToLinear(u_bloom3);
  }
  if (u_count >= 5.0) {
    float w = evalBloom(4, uv, p, aspect, u_time);
    totalW += w;
    accumC += w * srgbToLinear(u_bloom4);
  }

  vec3 bloomLin = accumC / max(totalW, 0.0001);
  float energy = 1.0 - exp(-1.35 * totalW);

  // Dark optical composite: optically matched to v0.3.17 (#283142/#172554 + aurora + 50% dim veil)
  // in a single WebGL pass (zero extra overdraw), harmonizing bloom temperature with each theme's
  // base hue while clamping perceptual luminance at Y <= 0.044 for serene velvety depth & high WCAG contrast.
  vec3 deepBase = baseLin * 0.60;
  float basePeak = max(max(baseLin.r, baseLin.g), max(baseLin.b, 0.004));
  vec3 baseHue = clamp(baseLin / basePeak, 0.0, 1.0);
  vec3 tintedBloom = mix(bloomLin, bloomLin * mix(vec3(0.45), vec3(1.15), baseHue), 0.55);
  vec3 screenLift = 1.0 - (1.0 - deepBase) * (1.0 - tintedBloom * 0.30);
  vec3 darkLin = mix(deepBase, screenLift, clamp(energy * 0.42 * u_intensity, 0.0, 0.60));
  float yDark = dot(darkLin, vec3(0.2126, 0.7152, 0.0722));
  if (yDark > 0.0001) {
    float yCap = 0.044;
    float yClamped = yCap * (yDark / (yDark + yCap * 0.55));
    float yTarget = min(yDark, max(yClamped, min(yDark, yCap * 0.85)));
    darkLin *= (yTarget / yDark);
  }

  // Light optical composite: optically matched to v0.3.17 (#edf3fe/#dbeafe + aurora + 24% dim veil)
  // in a single pass (Y ~ 0.52-0.64) so crisp white composer & New Session surfaces pop effortlessly
  // while keeping a hue-preserving luminance floor (Y >= 0.52) for WCAG AAA dark-ink legibility.
  vec3 mistBase = baseLin * 0.72;
  vec3 softWash = mix(mistBase, bloomLin, 0.78);
  vec3 lightLin = mix(mistBase, softWash, clamp(energy * 0.52 * u_intensity, 0.0, 0.58));
  float yLight = dot(lightLin, vec3(0.2126, 0.7152, 0.0722));
  if (yLight < 0.52) {
    float lift = clamp((0.52 - yLight) / max(1.0 - yLight, 0.05), 0.0, 1.0);
    float baseMax = max(max(baseLin.r, baseLin.g), max(baseLin.b, 0.001));
    vec3 tintedPaper = mix(vec3(0.88), clamp(baseLin / baseMax, 0.0, 1.0) * 0.90, 0.45);
    lightLin = mix(lightLin, tintedPaper, lift * 0.82);
  }

  vec3 colLin = mix(lightLin, darkLin, u_isDark);

  // Subtle 6% peripheral depth vignette anchoring window corners.
  float vig = 1.0 - 0.06 * smoothstep(0.35, 1.15, length(p));
  colLin *= mix(1.0, vig, 0.45 + 0.55 * u_isDark);

  vec3 col = linearToSrgb(colLin);

  // Triangular-PDF IGN dithering (±0.75/255) eliminating 8-bit banding.
  float n1 = ign(gl_FragCoord.xy);
  float n2 = ign(gl_FragCoord.xy + vec2(17.0, 31.0));
  float dither = (n1 + n2 - 1.0) * (0.75 / 255.0);
  col = clamp(col + vec3(dither), 0.0, 1.0);

  gl_FragColor = vec4(col, 1.0);
}
`

interface GradientBackend {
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

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (shader === null) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

interface WebGLBackendResult {
  readonly backend: GradientBackend | null
  /** True when WebGL locked the canvas context mode before failing initialization. */
  readonly tainted: boolean
}

function releaseWebGLContext(gl: WebGLRenderingContext): void {
  try {
    const lose = gl.getExtension('WEBGL_lose_context')
    lose?.loseContext()
  } catch {
    // Ignore teardown failures on an already-lost context.
  }
}

function createWebGLBackend(canvas: HTMLCanvasElement): WebGLBackendResult {
  const attrs: WebGLContextAttributes = {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
    powerPreference: 'low-power',
  }
  let gl: WebGLRenderingContext | null = null
  let kind: 'webgl2' | 'webgl' = 'webgl2'
  try {
    gl = canvas.getContext('webgl2', attrs)
  } catch {
    gl = null
  }
  if (gl === null) {
    kind = 'webgl'
    try {
      gl = canvas.getContext('webgl', attrs)
    } catch {
      gl = null
    }
  }
  if (gl === null) return { backend: null, tainted: false }

  const vert = compileShader(gl, gl.VERTEX_SHADER, FLUID_VERTEX_SHADER)
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, FLUID_FRAGMENT_SHADER)
  if (vert === null || frag === null) {
    if (vert !== null) gl.deleteShader(vert)
    if (frag !== null) gl.deleteShader(frag)
    releaseWebGLContext(gl)
    return { backend: null, tainted: true }
  }
  const program = gl.createProgram()
  gl.attachShader(program, vert)
  gl.attachShader(program, frag)
  gl.linkProgram(program)
  gl.deleteShader(vert)
  gl.deleteShader(frag)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    releaseWebGLContext(gl)
    return { backend: null, tainted: true }
  }

  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)

  const posLoc = gl.getAttribLocation(program, 'a_pos')
  const uTime = gl.getUniformLocation(program, 'u_time')
  const uResolution = gl.getUniformLocation(program, 'u_resolution')
  const uVariant = gl.getUniformLocation(program, 'u_variant')
  const uCount = gl.getUniformLocation(program, 'u_count')
  const uIsDark = gl.getUniformLocation(program, 'u_isDark')
  const uIntensity = gl.getUniformLocation(program, 'u_intensity')
  const uBaseStart = gl.getUniformLocation(program, 'u_baseStart')
  const uBaseEnd = gl.getUniformLocation(program, 'u_baseEnd')
  const uBlooms = [
    gl.getUniformLocation(program, 'u_bloom0'),
    gl.getUniformLocation(program, 'u_bloom1'),
    gl.getUniformLocation(program, 'u_bloom2'),
    gl.getUniformLocation(program, 'u_bloom3'),
    gl.getUniformLocation(program, 'u_bloom4'),
  ]

  gl.useProgram(program)
  if (posLoc >= 0) {
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
  }

  const context = gl
  let lastWidth = -1
  let lastHeight = -1
  let lastVariant = -1
  let lastCount = -1
  let lastIsDark = -1
  let lastIntensity = -1
  let lastPalette: GradientPalette | null = null
  return {
    tainted: false,
    backend: {
      kind,
      render(timeSec, width, height, config, palette, intensity): void {
        if (context.isContextLost()) return
        if (width !== lastWidth || height !== lastHeight) {
          context.viewport(0, 0, width, height)
          if (uResolution !== null) context.uniform2f(uResolution, width, height)
          lastWidth = width
          lastHeight = height
        }
        if (uTime !== null) context.uniform1f(uTime, timeSec)
        const variantIdx = VARIANT_INDEX[config.variant]
        if (variantIdx !== lastVariant) {
          if (uVariant !== null) context.uniform1f(uVariant, variantIdx)
          lastVariant = variantIdx
        }
        if (config.count !== lastCount) {
          if (uCount !== null) context.uniform1f(uCount, config.count)
          lastCount = config.count
        }
        const darkFlag = palette.isDark ? 1 : 0
        if (darkFlag !== lastIsDark) {
          if (uIsDark !== null) context.uniform1f(uIsDark, darkFlag)
          lastIsDark = darkFlag
        }
        if (intensity !== lastIntensity) {
          if (uIntensity !== null) context.uniform1f(uIntensity, intensity)
          lastIntensity = intensity
        }
        if (palette !== lastPalette) {
          const [start, end, b0, b1, b2, b3, b4] = palette.slots
          if (uBaseStart !== null) context.uniform3f(uBaseStart, start[0], start[1], start[2])
          if (uBaseEnd !== null) context.uniform3f(uBaseEnd, end[0], end[1], end[2])
          const bloomColors = [b0, b1, b2, b3, b4] as const
          for (let i = 0; i < 5; i += 1) {
            const loc = uBlooms[i]
            const color = bloomColors[i]
            if (loc !== null && loc !== undefined && color !== undefined) {
              context.uniform3f(loc, color[0], color[1], color[2])
            }
          }
          lastPalette = palette
        }
        context.drawArrays(context.TRIANGLES, 0, 3)
      },
      dispose(): void {
        try {
          context.deleteBuffer(buffer)
          context.deleteProgram(program)
        } catch {
          // Ignore teardown failures on an already-lost context.
        }
        releaseWebGLContext(context)
      },
    },
  }
}

function rgbaCss(rgb: Rgb01, alpha: number): string {
  const r = Math.round(rgb[0] * 255)
  const g = Math.round(rgb[1] * 255)
  const b = Math.round(rgb[2] * 255)
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`
}

function createCanvas2DBackend(canvas: HTMLCanvasElement): GradientBackend | null {
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d', { alpha: false })
  } catch {
    ctx = null
  }
  if (ctx === null) return null
  const context = ctx
  const TAU = Math.PI * 2
  return {
    kind: '2d',
    render(timeSec, width, height, config, palette, intensity): void {
      const [start, end] = palette.slots
      const base = context.createLinearGradient(0, height, width * 0.84, 0)
      base.addColorStop(0, rgbaCss(start, 1))
      base.addColorStop(1, rgbaCss(end, 1))
      context.globalCompositeOperation = 'source-over'
      context.fillStyle = base
      context.fillRect(0, 0, width, height)

      const maxDim = Math.max(width, height)
      const alphaScale = (palette.isDark ? 0.28 : 0.38) * intensity
      if (!palette.isDark) {
        context.fillStyle = 'rgba(20, 32, 52, 0.08)'
        context.fillRect(0, 0, width, height)
      }
      context.globalCompositeOperation = palette.isDark ? 'screen' : 'source-over'

      const auroraSpecs: readonly (readonly [number, number, number, number])[] = [
        [0.34, 34, 1, 0],
        [0.54, 42, -1, 1.4],
        [0.25, 28, 1, 2.7],
        [0.68, 46, -1, 4.1],
        [0.46, 38, 1, 5.2],
      ]
      const raySpecs: readonly (readonly [number, number, number])[] = [
        [0.18, 28, 1],
        [0.68, 36, -1],
        [1.15, 24, 1],
        [-0.25, 34, -1],
        [0.45, 32, 1],
      ]
      const chaosSpecs: readonly (readonly [number, number, number, number])[] = [
        [TAU / 14, TAU / 11, 0, 0.8],
        [-TAU / 18, TAU / 15, 1.3, 2.1],
        [TAU / 11, -TAU / 13, 2.6, 0.4],
        [-TAU / 16, -TAU / 12, 3.9, 3.2],
        [TAU / 13, TAU / 17, 5.1, 1.7],
      ]

      for (let i = 0; i < config.count; i += 1) {
        const color = palette.slots[i + 2]
        if (color === undefined) continue
        if (config.variant === 'aurora') {
          const [baseY, period, dir, phase] = auroraSpecs[i] ?? [0.46, 38, 1, 0]
          const cx = width * (0.5 + 0.28 * Math.sin(timeSec * (TAU / period) * dir + phase))
          const cy = height * (baseY + 0.08 * Math.sin(timeSec * (TAU / period) + phase))
          context.save()
          context.translate(cx, cy)
          context.scale(1.85, 0.44)
          const r = maxDim * 0.46
          const grad = context.createRadialGradient(0, 0, 0, 0, 0, r)
          grad.addColorStop(0, rgbaCss(color, alphaScale * 0.92))
          grad.addColorStop(0.5, rgbaCss(color, alphaScale * 0.36))
          grad.addColorStop(1, rgbaCss(color, 0))
          context.fillStyle = grad
          context.fillRect(-r, -r, r * 2, r * 2)
          context.restore()
          continue
        }
        if (config.variant === 'rays') {
          const [baseAng, period, dir] = raySpecs[i] ?? [0.2, 30, 1]
          const angle = baseAng + 0.42 * Math.sin(timeSec * (TAU / period) * dir + i * 1.1)
          const ox = width * (0.22 + 0.06 * Math.sin(timeSec * 0.16))
          const oy = height * (0.14 + 0.04 * Math.cos(timeSec * 0.13))
          const len = maxDim * 1.05
          const grad = context.createLinearGradient(ox, oy, ox + Math.cos(angle) * len, oy + Math.sin(angle) * len)
          grad.addColorStop(0, rgbaCss(color, alphaScale * 0.78))
          grad.addColorStop(0.6, rgbaCss(color, alphaScale * 0.24))
          grad.addColorStop(1, rgbaCss(color, 0))
          context.save()
          context.translate(ox, oy)
          context.rotate(angle)
          context.fillStyle = grad
          context.beginPath()
          context.moveTo(0, 0)
          context.arc(0, 0, len, -0.34, 0.34)
          context.closePath()
          context.fill()
          context.restore()
          continue
        }
        let cx = width * 0.5
        let cy = height * 0.5
        let radius = maxDim * 0.52
        if (config.variant === 'chaos') {
          const [fx, fy, px, py] = chaosSpecs[i] ?? [TAU / 14, TAU / 11, 0, 0]
          cx = width * (0.5 + 0.32 * Math.sin(timeSec * fx + px))
          cy = height * (0.5 + 0.30 * Math.cos(timeSec * fy + py))
          radius = maxDim * (0.30 + 0.08 * Math.sin(timeSec * 0.55 + px))
        } else {
          if (i === 0) {
            cx = width * 0.28
            cy = height * (0.36 + 0.24 * Math.sin(timeSec * (TAU / 28)))
            radius = maxDim * 0.54
          } else if (i === 1) {
            const a = -timeSec * (TAU / 21) + 0.9
            cx = width * (0.74 + 0.14 * Math.cos(a))
            cy = height * (0.66 + 0.18 * Math.sin(a))
            radius = maxDim * 0.50
          } else if (i === 2) {
            const a = timeSec * (TAU / 38) + 1.8
            cx = width * (0.64 + 0.18 * Math.cos(a))
            cy = height * (0.32 + 0.20 * Math.sin(a))
            radius = maxDim * 0.56
          } else if (i === 3) {
            cx = width * (0.36 + 0.28 * Math.sin(timeSec * (TAU / 34) + 0.7))
            cy = height * (0.72 + 0.10 * Math.cos(timeSec * (TAU / 34) * 1.2))
            radius = maxDim * 0.52
          } else {
            const a = timeSec * (TAU / 25) + 2.6
            cx = width * (0.53 + 0.18 * Math.cos(a))
            cy = height * (0.48 + 0.16 * Math.sin(a))
            radius = maxDim * 0.48
          }
        }
        const grad = context.createRadialGradient(cx, cy, 0, cx, cy, radius)
        grad.addColorStop(0, rgbaCss(color, alphaScale))
        grad.addColorStop(0.5, rgbaCss(color, alphaScale * 0.42))
        grad.addColorStop(1, rgbaCss(color, 0))
        context.fillStyle = grad
        context.fillRect(0, 0, width, height)
      }

      // Gentle contrast-guard veil matching WebGL luminance clamp bounds.
      context.globalCompositeOperation = 'source-over'
      context.fillStyle = palette.isDark ? rgbaCss(start, 0.24) : rgbaCss(start, 0.18)
      context.fillRect(0, 0, width, height)
    },
    dispose(): void {
      // Canvas2D holds no explicit GPU objects beyond the canvas backing store.
    },
  }
}

/**
 * Create an ambient fluid renderer bound to a `<canvas>`.
 * Handles WebGL2 → WebGL1 → Canvas2D fallback (with clean canvas replacement on
 * tainted WebGL failures), timer-gated adaptive frame pacing, smooth focus/blur
 * velocity damping, Claude warm micro-drift, and immediate zero-rAF teardown
 * when hidden / minimized / minimal / Codex / reduced-motion.
 */
export function createAmbientFluidRenderer(
  initialCanvas: HTMLCanvasElement,
  initial: GradientConfigState,
  options: AmbientFluidOptions = {},
): AmbientFluidRenderer {
  const maxPixels = options.maxPixels ?? GRADIENT_MAX_PIXELS
  const preview = options.preview === true
  const canvasId = options.canvasId ?? initialCanvas.id

  let canvas = initialCanvas
  let config: GradientConfigState = { ...initial }
  let backend: GradientBackend | null = null
  let palette: GradientPalette = resolveGradientPalette(config)
  let rafId = 0
  let themeMutationRafId = 0
  let pendingStaticCommit = false
  let paceTimer: ReturnType<typeof setTimeout> | null = null
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  let focused = preview ? true : (typeof document.hasFocus === 'function' ? document.hasFocus() : true)
  let velocityScale = focused ? 1 : 0
  let focusTransitionStartMs = 0
  let focusTransitionKind: 'idle' | 'decay' | 'ramp' = 'idle'
  let contextLost = false
  let canvasTainted = false
  let destroyed = false
  let elapsedSec = 0
  let lastTickMs = 0
  let lastRenderMs = -Infinity
  let deferUntilMs = 0
  let busyUntilMs = 0
  let lastBusyProbeMs = -Infinity
  let streamingActive = false

  const reducedMotion: MediaQueryList | null = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null

  const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : 0)

  const activeSkin = (): string => resolveEffectiveSkin(config.skin)

  const isBusyActivity = (now: number): boolean => {
    if (preview) return false
    if (now < busyUntilMs) return true
    if (now - lastBusyProbeMs >= 500) {
      lastBusyProbeMs = now
      streamingActive = typeof document.querySelector === 'function'
        && document.querySelector('[data-chat-running]') !== null
    }
    return streamingActive
  }

  const effectiveStepMs = (now?: number): number => {
    if (options.stepMs !== undefined) return options.stepMs
    const baseStep = !preview && activeSkin() === 'claude'
      ? GRADIENT_CLAUDE_STEP_MS
      : isLowPowerGpu()
        ? GRADIENT_LOW_POWER_STEP_MS
        : GRADIENT_STEP_MS
    if (isBusyActivity(now ?? nowMs())) {
      return Math.max(baseStep, GRADIENT_BUSY_STEP_MS)
    }
    return baseStep
  }

  const effectiveSpeedMultiplier = (): number => (!preview && activeSkin() === 'claude' ? 0.25 : 1)
  const effectiveIntensity = (): number => (!preview && activeSkin() === 'claude' ? 0.72 : 1)

  const syncBufferSize = (): void => {
    let cssW = 0
    let cssH = 0
    if (preview) {
      const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null
      cssW = rect && rect.width > 0 ? rect.width : 320
      cssH = rect && rect.height > 0 ? rect.height : 112
    } else if (typeof window !== 'undefined') {
      cssW = window.innerWidth
      cssH = window.innerHeight
    }
    const { width, height } = computeGradientBufferSize(cssW, cssH, maxPixels)
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
  }

  const isBackdropGradientActive = (): boolean => {
    if (preview) return true
    const root = document.documentElement
    if (root.hasAttribute(MINIMAL_ATTR_NAME)) return false
    const backdrop = root.getAttribute(BACKDROP_ATTR_NAME)
    if (backdrop !== null && backdrop !== 'gradient') return false
    return true
  }

  const isGradientSurfaceAllowed = (): boolean => {
    if (destroyed || !canvas.isConnected) return false
    if (!isBackdropGradientActive()) return false
    if (!preview && activeSkin() === 'codex') return false
    return true
  }

  const shouldAnimate = (): boolean => {
    if (!isGradientSurfaceAllowed() || contextLost || backend === null) return false
    if (document.visibilityState === 'hidden') return false
    if (!preview && document.documentElement.hasAttribute(WINDOW_HIDDEN_ATTR)) return false
    if (reducedMotion?.matches === true) return false
    if (!preview && !focused && focusTransitionKind !== 'decay') return false
    return true
  }

  const stopLoop = (): void => {
    if (paceTimer !== null) {
      clearTimeout(paceTimer)
      paceTimer = null
    }
    if (rafId !== 0) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      rafId = 0
    }
    lastTickMs = 0
  }

  const detachCanvasListeners = (target: HTMLCanvasElement): void => {
    target.removeEventListener('webglcontextlost', onContextLost)
    target.removeEventListener('webglcontextrestored', onContextRestored)
  }

  const attachCanvasListeners = (target: HTMLCanvasElement): void => {
    target.addEventListener('webglcontextlost', onContextLost)
    target.addEventListener('webglcontextrestored', onContextRestored)
  }

  const replaceCanvasNode = (): HTMLCanvasElement => {
    const oldCanvas = canvas
    detachCanvasListeners(oldCanvas)
    const fresh = document.createElement('canvas')
    if (canvasId) fresh.id = canvasId
    if (oldCanvas.className) fresh.className = oldCanvas.className
    fresh.setAttribute('aria-hidden', 'true')
    if (oldCanvas.parentNode !== null) {
      oldCanvas.parentNode.replaceChild(fresh, oldCanvas)
    }
    oldCanvas.width = 0
    oldCanvas.height = 0
    canvas = fresh
    contextLost = false
    attachCanvasListeners(canvas)
    return fresh
  }

  const acquireBackend = (canvasAlreadyWebGLTainted: boolean): GradientBackend | null => {
    const attempt = createWebGLBackend(canvas)
    if (attempt.backend !== null) return attempt.backend
    if (attempt.tainted || canvasAlreadyWebGLTainted) {
      replaceCanvasNode()
    }
    return createCanvas2DBackend(canvas)
  }

  const releaseBackend = (): void => {
    stopLoop()
    focusTransitionKind = 'idle'
    if (backend === null) {
      if (canvas.width !== 0) canvas.width = 0
      if (canvas.height !== 0) canvas.height = 0
      return
    }
    const wasWebGL = backend.kind !== '2d'
    if (wasWebGL) detachCanvasListeners(canvas)
    backend.dispose()
    backend = null
    canvas.width = 0
    canvas.height = 0
    if (wasWebGL) {
      canvasTainted = true
      contextLost = false
    }
  }

  const ensureBackend = (): boolean => {
    if (destroyed) return false
    if (backend !== null) return !contextLost
    if (canvasTainted) {
      replaceCanvasNode()
      canvasTainted = false
      contextLost = false
    } else if (contextLost) {
      return false
    }
    syncBufferSize()
    backend = acquireBackend(false)
    return backend !== null
  }

  const paintFrame = (): void => {
    if (backend === null || contextLost || destroyed) return
    if (canvas.width <= 0 || canvas.height <= 0) syncBufferSize()
    backend.render(elapsedSec, canvas.width, canvas.height, config, palette, effectiveIntensity())
  }

  const requestFrame = (): void => {
    paceTimer = null
    if (!shouldAnimate()) return
    if (rafId === 0 && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(step)
    }
  }

  const scheduleNextTick = (now?: number): void => {
    if (!shouldAnimate()) return
    if (rafId !== 0 || paceTimer !== null) return
    const current = now ?? nowMs()
    const stepMs = effectiveStepMs(current)
    const nextAt = Math.max(lastRenderMs + stepMs, deferUntilMs)
    const remaining = nextAt - current
    if (remaining > 6) {
      paceTimer = setTimeout(requestFrame, Math.max(1, Math.floor(remaining - 4)))
      return
    }
    requestFrame()
  }

  const step = (now: number): void => {
    rafId = 0
    if (destroyed) return
    if (!isGradientSurfaceAllowed()) {
      releaseBackend()
      return
    }
    if (!shouldAnimate()) return

    // Update focus/blur inertial velocity curve.
    if (!preview && focusTransitionKind === 'decay') {
      const elapsedDecay = Math.max(0, now - focusTransitionStartMs)
      const ratio = elapsedDecay / GRADIENT_BLUR_DECAY_MS
      velocityScale = Math.exp(-3.5 * ratio)
      if (elapsedDecay >= GRADIENT_BLUR_DECAY_MS || velocityScale < 0.01) {
        velocityScale = 0
        focusTransitionKind = 'idle'
        paintFrame()
        lastRenderMs = now
        stopLoop()
        return
      }
    } else if (!preview && focusTransitionKind === 'ramp') {
      const elapsedRamp = Math.max(0, now - focusTransitionStartMs)
      const u = Math.min(1, elapsedRamp / GRADIENT_FOCUS_RAMP_MS)
      // Ease-out cubic velocity ramp
      velocityScale = 1 - ((1 - u) ** 3)
      if (u >= 1) {
        velocityScale = 1
        focusTransitionKind = 'idle'
      }
    }

    if (lastTickMs > 0) {
      const dtSec = Math.min(0.25, Math.max(0, (now - lastTickMs) / 1000))
      elapsedSec = (elapsedSec + dtSec * config.speed * effectiveSpeedMultiplier() * velocityScale) % 3600
    }
    lastTickMs = now
    const stepMs = effectiveStepMs(now)
    if (now >= deferUntilMs && now - lastRenderMs + 0.5 >= stepMs) {
      paintFrame()
      lastRenderMs = now
    }
    scheduleNextTick(now)
  }

  const syncLoop = (forceStaticPaint = false): void => {
    if (destroyed) return
    if (!isGradientSurfaceAllowed()) {
      releaseBackend()
      return
    }
    if (contextLost && !canvasTainted) {
      stopLoop()
      return
    }
    if (!ensureBackend()) {
      stopLoop()
      return
    }
    if (shouldAnimate()) {
      const now = nowMs()
      if (forceStaticPaint) {
        paintFrame()
        lastRenderMs = now
        lastTickMs = now
      }
      scheduleNextTick(now)
      return
    }
    stopLoop()
    if (forceStaticPaint) {
      paintFrame()
    }
  }

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      focusTransitionKind = 'idle'
      velocityScale = focused ? 1 : 0
    }
    syncLoop(false)
  }

  const onWindowBlur = (): void => {
    if (preview || !focused) return
    focused = false
    if (velocityScale <= 0.01 || !isGradientSurfaceAllowed() || reducedMotion?.matches === true) {
      velocityScale = 0
      focusTransitionKind = 'idle'
      stopLoop()
      return
    }
    // Smooth exponential coast over GRADIENT_BLUR_DECAY_MS before 0-rAF sleep.
    focusTransitionKind = 'decay'
    focusTransitionStartMs = nowMs()
    scheduleNextTick(focusTransitionStartMs)
  }

  const onWindowFocus = (): void => {
    if (preview || focused) return
    focused = true
    focusTransitionKind = 'ramp'
    focusTransitionStartMs = nowMs()
    syncLoop(false)
  }

  const onResize = (): void => {
    if (resizeTimer !== null) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      resizeTimer = null
      if (destroyed) return
      if (!isGradientSurfaceAllowed()) {
        releaseBackend()
        return
      }
      if (!ensureBackend()) return
      syncBufferSize()
      paintFrame()
    }, 150)
  }

  const onScrollDefer = (): void => {
    if (!preview && typeof performance !== 'undefined') {
      deferUntilMs = performance.now() + 80
    }
  }

  const onKeyActivity = (): void => {
    if (!preview && typeof performance !== 'undefined') {
      busyUntilMs = performance.now() + 800
    }
  }

  const samePalette = (left: GradientPalette, right: GradientPalette): boolean => {
    if (left.isDark !== right.isDark) return false
    for (let i = 0; i < left.slots.length; i += 1) {
      const a = left.slots[i]
      const b = right.slots[i]
      if (a === undefined || b === undefined) return false
      if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) return false
    }
    return true
  }

  const onReducedMotionChange = (): void => { syncLoop(true) }

  const onContextLost = (event: Event): void => {
    if (event.currentTarget !== canvas) return
    event.preventDefault()
    contextLost = true
    stopLoop()
  }

  const onContextRestored = (event: Event): void => {
    if (destroyed || event.currentTarget !== canvas) return
    contextLost = false
    if (!isGradientSurfaceAllowed()) {
      releaseBackend()
      return
    }
    syncBufferSize()
    backend = acquireBackend(true)
    canvasTainted = false
    palette = resolveGradientPalette(config)
    syncLoop(true)
  }

  const flushThemeMutation = (): void => {
    themeMutationRafId = 0
    const commitStatic = pendingStaticCommit
    pendingStaticCommit = false
    if (destroyed) return
    if (!isGradientSurfaceAllowed()) {
      releaseBackend()
      return
    }
    const nextPalette = resolveGradientPalette(config)
    const paletteChanged = !samePalette(palette, nextPalette)
    if (paletteChanged) palette = nextPalette
    if (paletteChanged || commitStatic || backend === null) {
      syncLoop(true)
      return
    }
    syncLoop(false)
  }

  const onThemeMutation = (records: MutationRecord[]): void => {
    if (destroyed) return
    const rootMutated = records.some(record => record.target === document.documentElement)
    if (rootMutated) {
      if (themeMutationRafId !== 0) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(themeMutationRafId)
        themeMutationRafId = 0
      }
      pendingStaticCommit = false
      if (!isGradientSurfaceAllowed()) {
        releaseBackend()
        return
      }
      const hadBackend = backend !== null
      const nextPalette = resolveGradientPalette(config)
      const paletteChanged = !samePalette(palette, nextPalette)
      if (paletteChanged) palette = nextPalette
      syncLoop(paletteChanged || !hadBackend)
      // Commit a single rAF frame when stationary (unfocused / hidden / reduced-motion)
      // so Chromium marks the WebGL layer damaged alongside the synchronous static draw.
      if (!shouldAnimate() && isGradientSurfaceAllowed() && typeof requestAnimationFrame === 'function') {
        pendingStaticCommit = true
        themeMutationRafId = requestAnimationFrame(flushThemeMutation)
      }
      return
    }
    if (!isGradientSurfaceAllowed()) {
      releaseBackend()
      return
    }
    // Paint immediately into the preserved buffer when paused so hidden windows do not wait on throttled rAF.
    if (!shouldAnimate()) {
      const nextPalette = resolveGradientPalette(config)
      if (!samePalette(palette, nextPalette)) {
        palette = nextPalette
        syncLoop(true)
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      if (themeMutationRafId === 0) {
        themeMutationRafId = requestAnimationFrame(flushThemeMutation)
      }
      return
    }
    flushThemeMutation()
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(onThemeMutation)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [SKIN_ATTR_NAME, THEME_ATTR_NAME, BACKDROP_ATTR_NAME, MINIMAL_ATTR_NAME, WINDOW_HIDDEN_ATTR],
    })
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-ds-dark-theme', 'style'],
    })
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  if (typeof window !== 'undefined') {
    if (!preview) {
      window.addEventListener('blur', onWindowBlur)
      window.addEventListener('focus', onWindowFocus)
      window.addEventListener('wheel', onScrollDefer, { passive: true })
      window.addEventListener('keydown', onKeyActivity, { passive: true })
    }
    window.addEventListener('resize', onResize)
  }
  reducedMotion?.addEventListener('change', onReducedMotionChange)
  attachCanvasListeners(canvas)

  syncLoop(true)

  return {
    get canvas(): HTMLCanvasElement {
      return canvas
    },
    update(next: GradientConfigState): void {
      if (destroyed) return
      config = { ...next }
      const nextPalette = resolveGradientPalette(config)
      if (!samePalette(palette, nextPalette)) palette = nextPalette
      syncBufferSize()
      syncLoop(true)
    },
    destroy(): void {
      if (destroyed) return
      destroyed = true
      stopLoop()
      if (themeMutationRafId !== 0) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(themeMutationRafId)
        themeMutationRafId = 0
      }
      pendingStaticCommit = false
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer)
        resizeTimer = null
      }
      observer?.disconnect()
      observer = null
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (typeof window !== 'undefined') {
        if (!preview) {
          window.removeEventListener('blur', onWindowBlur)
          window.removeEventListener('focus', onWindowFocus)
          window.removeEventListener('wheel', onScrollDefer)
          window.removeEventListener('keydown', onKeyActivity)
        }
        window.removeEventListener('resize', onResize)
      }
      reducedMotion?.removeEventListener('change', onReducedMotionChange)
      detachCanvasListeners(canvas)
      backend?.dispose()
      backend = null
      canvas.width = 0
      canvas.height = 0
    },
  }
}
