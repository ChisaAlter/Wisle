/** Shared next-gen optical running-beam renderer used by InputBar and the Settings preview. */
import { useEffect, useLayoutEffect, useMemo, useState, type CSSProperties } from 'react'
import clsx from 'clsx'
import { useMinimalMode } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  COMPOSER_BEAM_PALETTE_COLORS,
  normalizeComposerBeamStyle,
  type ComposerBeamStyle,
} from '../submission-settings.ts'
import css from './ComposerBeam.module.css'

type BeamVariables = CSSProperties & Record<string, string | number>

/** Five-state interruptible lifecycle: unmounted <-> entering -> active -> exiting -> unmounted. */
type BeamPhase = 'unmounted' | 'entering' | 'active' | 'exiting'

/** Exit duration in ms; matches `--ds-duration-beam-out` (420ms) for smooth afterglow dissipation. */
const BEAM_EXIT_MS = 420

/** Hue cycle range threshold (deg) above which tri-phase chromatic relay prevents muddy midpoints. */
const TRI_PHASE_HUE_THRESHOLD = 45

const EASING_VALUES: Record<ComposerBeamStyle['easing'], string> = {
  linear: 'linear',
  ease: 'ease',
  'ease-in-out': 'ease-in-out',
  'cubic-bezier': 'cubic-bezier(.4, 0, .2, 1)',
}

const opacity = (value: number): number => Number(value.toFixed(4))

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

function parseHexRgb(hex: string): readonly [number, number, number] | undefined {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim())
  const rHex = match?.[1]
  const gHex = match?.[2]
  const bHex = match?.[3]
  if (rHex === undefined || gHex === undefined || bHex === undefined) return undefined
  return [
    Number.parseInt(rHex, 16),
    Number.parseInt(gHex, 16),
    Number.parseInt(bHex, 16),
  ]
}

/**
 * Pure-JS W3C CSS Filter Effects Level 1 equivalent of `brightness(1.3) saturate(1.2)`
 * in sRGB space with Rec.709 luma coefficients, preserving zero CSS filter cost.
 */
export function boostNeonColor(hex: string, brightness = 1.3, saturate = 1.2): string {
  const rgb = parseHexRgb(hex)
  if (!rgb) return hex
  const r = clamp01((rgb[0] / 255) * brightness)
  const g = clamp01((rgb[1] / 255) * brightness)
  const b = clamp01((rgb[2] / 255) * brightness)

  const nr = clamp01((0.213 + 0.787 * saturate) * r + (0.715 - 0.715 * saturate) * g + (0.072 - 0.072 * saturate) * b)
  const ng = clamp01((0.213 - 0.213 * saturate) * r + (0.715 + 0.285 * saturate) * g + (0.072 - 0.072 * saturate) * b)
  const nb = clamp01((0.213 - 0.213 * saturate) * r + (0.715 - 0.715 * saturate) * g + (0.072 + 0.928 * saturate) * b)

  const toHex = (channel: number): string =>
    Math.round(channel * 255).toString(16).padStart(2, '0')
  return `#${toHex(nr)}${toHex(ng)}${toHex(nb)}`
}

function prefersReducedMotion(): boolean {
  return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
  const clamped = Math.min(1, Math.max(0, c))
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * (clamped ** (1 / 2.4)) - 0.055
}

/**
 * Pure-JS OKLCH hue rotation on a `#rrggbb` hex color: preserves perceived
 * lightness and chroma cleanly across all hue angles with zero CSS filter cost.
 */
function shiftHexHueOklch(hex: string, deltaDeg: number): string {
  const normalized = ((deltaDeg % 360) + 360) % 360
  if (normalized === 0) return hex
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim())
  const rHex = match?.[1]
  const gHex = match?.[2]
  const bHex = match?.[3]
  if (rHex === undefined || gHex === undefined || bHex === undefined) return hex

  const lr = srgbToLinear(Number.parseInt(rHex, 16) / 255)
  const lg = srgbToLinear(Number.parseInt(gHex, 16) / 255)
  const lb = srgbToLinear(Number.parseInt(bHex, 16) / 255)

  // Linear sRGB -> LMS -> OKLab
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)

  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const b = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s

  const chroma = Math.hypot(a, b)
  if (chroma < 1e-5) return hex
  const hueRad = Math.atan2(b, a) + (normalized * Math.PI) / 180
  const cosH = Math.cos(hueRad)
  const sinH = Math.sin(hueRad)

  const toLinear = (cScale: number): [number, number, number] => {
    const na = cScale * cosH
    const nb = cScale * sinH
    const l_ = L + 0.3963377774 * na + 0.2158037573 * nb
    const m_ = L - 0.1055613458 * na - 0.0638541728 * nb
    const s_ = L - 0.0894841775 * na - 1.2914855480 * nb
    const l3 = l_ * l_ * l_
    const m3 = m_ * m_ * m_
    const s3 = s_ * s_ * s_
    return [
      4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
      -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
      -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3,
    ]
  }

  let rgb = toLinear(chroma)
  const inGamut = (v: [number, number, number]): boolean =>
    v[0] >= -1e-4 && v[0] <= 1.0001 && v[1] >= -1e-4 && v[1] <= 1.0001 && v[2] >= -1e-4 && v[2] <= 1.0001

  // Binary-search chroma gamut clamp so rotated colors keep exact hue and lightness without channel clipping.
  if (!inGamut(rgb)) {
    let lo = 0
    let hi = chroma
    for (let step = 0; step < 10; step += 1) {
      const mid = (lo + hi) * 0.5
      const probe = toLinear(mid)
      if (inGamut(probe)) {
        lo = mid
        rgb = probe
      } else {
        hi = mid
      }
    }
  }

  const toHex = (linear: number): string =>
    Math.round(linearToSrgb(linear) * 255).toString(16).padStart(2, '0')
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`
}

function paletteColors(style: ComposerBeamStyle): readonly string[] {
  const raw = style.palette.kind === 'custom'
    ? style.palette.colors
    : COMPOSER_BEAM_PALETTE_COLORS[style.palette.id]
  if (style.hue === 0) return raw
  return raw.map(color => shiftHexHueOklch(color, style.hue))
}

type WindowStop = readonly [percent: number, alpha: number]

export const STROKE_WINDOW: readonly WindowStop[] = [
  [0, 0],
  [30, 0],
  [36, 0.1],
  [44, 0.35],
  [52, 1],
  [80, 1],
  [86, 0.35],
  [92, 0.1],
  [96, 0],
  [100, 0],
]

export const HALO_WINDOW: readonly WindowStop[] = [
  [0, 0],
  [50, 0],
  [58, 0.18],
  [64, 0.56],
  [69, 0.92],
  [71, 1],
  [75, 0.78],
  [80, 0.36],
  [86, 0],
  [100, 0],
]

export const INNER_WINDOW: readonly WindowStop[] = [
  [0, 0],
  [12, 0],
  [22, 0.14],
  [34, 0.38],
  [46, 0.76],
  [56, 0.96],
  [74, 0.96],
  [82, 0.62],
  [88, 0.22],
  [94, 0],
  [100, 0],
]

function sampleWindowAlpha(percent: number, windowStops: readonly WindowStop[]): number {
  const first = windowStops[0]
  const last = windowStops[windowStops.length - 1]
  if (!first || !last) return 0
  if (percent <= first[0]) return first[1]
  if (percent >= last[0]) return last[1]
  for (let index = 1; index < windowStops.length; index += 1) {
    const prev = windowStops[index - 1]
    const curr = windowStops[index]
    if (!prev || !curr) continue
    if (percent <= curr[0]) {
      const span = curr[0] - prev[0]
      if (span <= 0) return curr[1]
      return prev[1] + (curr[1] - prev[1]) * ((percent - prev[0]) / span)
    }
  }
  return last[1]
}

function sampleClosedRgb(
  percent: number,
  palette: readonly (readonly [number, number, number])[],
): readonly [number, number, number] {
  const fallback: readonly [number, number, number] = [59, 130, 246]
  const count = palette.length
  if (count === 1) return palette[0] ?? fallback
  const pos = (Math.min(100, Math.max(0, percent)) / 100) * count
  const baseIndex = Math.floor(pos)
  const left = palette[baseIndex % count] ?? fallback
  const right = palette[(baseIndex + 1) % count] ?? fallback
  const frac = pos - baseIndex
  return [
    Math.round(left[0] + (right[0] - left[0]) * frac),
    Math.round(left[1] + (right[1] - left[1]) * frac),
    Math.round(left[2] + (right[2] - left[2]) * frac),
  ]
}

/** Sample a closed-loop palette spectrum through a single-arc optical intensity window. */
function windowedConicGradient(colors: readonly string[], windowStops: readonly WindowStop[]): string {
  const samples = new Set<number>()
  for (const [percent] of windowStops) {
    samples.add(Number(percent.toFixed(2)))
  }
  const count = Math.max(1, colors.length)
  for (let index = 0; index <= count; index += 1) {
    samples.add(Number(((index / count) * 100).toFixed(2)))
  }
  for (let percent = 0; percent <= 100; percent += 3) {
    if (sampleWindowAlpha(percent, windowStops) > 0.001) {
      samples.add(percent)
    }
  }
  const sorted = [...samples].sort((left, right) => left - right)
  const parsed = (colors.length > 0 ? colors : ['#3b82f6']).map(color => parseHexRgb(color) ?? [59, 130, 246] as const)

  const evaluated = sorted.map((percent) => {
    const alpha = sampleWindowAlpha(percent, windowStops)
    if (alpha <= 0.001) {
      return { transparent: true, text: `transparent ${percent}%` }
    }
    const [r, g, b] = sampleClosedRgb(percent, parsed)
    return { transparent: false, text: `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))}) ${percent}%` }
  })

  const stops: string[] = []
  for (let index = 0; index < evaluated.length; index += 1) {
    const current = evaluated[index]
    if (!current) continue
    const prevTransparent = evaluated[index - 1]?.transparent === true
    const nextTransparent = evaluated[index + 1]?.transparent === true
    if (current.transparent && prevTransparent && nextTransparent) continue
    stops.push(current.text)
  }
  return `conic-gradient(from 0deg, ${stops.join(', ')})`
}

/**
 * Dual-layer stroke conic: focused luminous comet head (`54%..76%`) over a
 * single-arc aurora spectrum with true transparent negative space.
 */
function strokeGradient(colors: readonly string[]): string {
  const cometLayer = [
    'conic-gradient(from 0deg, ',
    'transparent 0%, transparent 54%, ',
    'rgba(255, 255, 255, 0.08) 58%, ',
    'rgba(255, 255, 255, 0.5) 64%, ',
    'rgba(255, 255, 255, 0.16) 70%, ',
    'transparent 76%, transparent 100%)',
  ].join('')

  return `${cometLayer}, ${windowedConicGradient(colors, STROKE_WINDOW)}`
}

/** Focused wide-angle exterior halo conic with a bright core at 70.5%. */
function haloGradient(colors: readonly string[]): string {
  const coreLayer = [
    'conic-gradient(from 0deg, ',
    'transparent 0%, transparent 65%, ',
    'rgba(255, 255, 255, 0.16) 68.5%, ',
    'rgba(255, 255, 255, 0.44) 70.5%, ',
    'rgba(255, 255, 255, 0.14) 73.5%, ',
    'transparent 77%, transparent 100%)',
  ].join('')

  return `${coreLayer}, ${windowedConicGradient(colors, HALO_WINDOW)}`
}

/** Single-arc ambient reflection gliding along the card's inner glass walls & corner puddles. */
function innerGradient(colors: readonly string[]): string {
  return windowedConicGradient(colors, INNER_WINDOW)
}

/** Resolve the local-clock dimming factor for an injected clock value. */
export function composerBeamNightFactor(style: ComposerBeamStyle, now = new Date()): number {
  if (!style.night.enabled) return 1
  const minute = now.getHours() * 60 + now.getMinutes()
  const { fromMinute, toMinute } = style.night
  const inWindow = fromMinute === toMinute
    ? true
    : fromMinute < toMinute
      ? minute >= fromMinute && minute < toMinute
      : minute >= fromMinute || minute < toMinute
  return inWindow ? 1 - style.night.dim / 100 : 1
}

/** Map persisted settings onto pure compositor CSS variables. */
function variables(style: ComposerBeamStyle, now: number): BeamVariables {
  const intensity = style.intensity / 100
  const bloom = style.bloom / 100
  const nightFactor = composerBeamNightFactor(style, new Date(now))
  const strokeOpacity = opacity(Math.min(1, 0.88 * intensity))
  const innerOpacity = opacity(Math.min(0.68, 0.48 * intensity * (0.65 + 0.35 * bloom)))
  const bloomOpacity = opacity(Math.min(0.92, 0.62 * intensity * bloom))
  // Breathing envelope wraps all 3 optical layers; 100% night dimming scales the floor to 0.
  const breatheFloorRatio = Math.max(0.18, 1 - style.breathing.amplitude * 0.72)
  const breatheLow = opacity(Math.min(nightFactor, nightFactor * breatheFloorRatio))
  const haloOutset = style.bloom > 0 && style.glowBlur > 0
    ? Math.min(16, Math.max(4, Math.round(style.glowBlur * 1.5)))
    : 0
  const haloFeather = Number(Math.max(4, haloOutset * 0.96).toFixed(2))
  const huedColors = paletteColors(style)
  const baseColors = huedColors.map(color => boostNeonColor(color))
  const showHueCycle = style.hueCycle.enabled && style.hueCycle.range > 0
  const useTriPhase = showHueCycle && style.hueCycle.range > TRI_PHASE_HUE_THRESHOLD

  const result: BeamVariables = {
    '--dsh-composer-beam-period': `${style.period}s`,
    '--dsh-composer-beam-stroke-opacity': strokeOpacity,
    '--dsh-composer-beam-inner-opacity': innerOpacity,
    '--dsh-composer-beam-bloom-opacity': bloomOpacity,
    '--dsh-composer-beam-breathe-low': breatheLow,
    '--dsh-composer-beam-hue-offset': `${style.hue}deg`,
    '--dsh-composer-beam-track-width': `${style.trackWidth}px`,
    '--dsh-composer-beam-glow-blur': `${style.glowBlur}px`,
    '--dsh-composer-beam-halo-outset': `${haloOutset}px`,
    '--dsh-composer-beam-halo-feather': `${haloFeather}px`,
    '--dsh-composer-beam-hue-cycle-range': `${style.hueCycle.range}deg`,
    '--dsh-composer-beam-hue-cycle-period': `${style.hueCycle.period}s`,
    '--dsh-composer-beam-breathing-amplitude': style.breathing.amplitude,
    '--dsh-composer-beam-breathing-period': `${style.breathing.period}s`,
    '--dsh-composer-beam-night-factor': opacity(nightFactor),
    '--dsh-composer-beam-easing': EASING_VALUES[style.easing],
    '--dsh-composer-beam-palette-gradient': strokeGradient(baseColors),
    '--dsh-composer-beam-inner-gradient': innerGradient(baseColors),
    '--dsh-composer-beam-bloom-gradient': haloGradient(baseColors),
  }

  if (showHueCycle) {
    const shiftedNeg = huedColors.map(color => boostNeonColor(shiftHexHueOklch(color, -style.hueCycle.range)))
    const shiftedPos = huedColors.map(color => boostNeonColor(shiftHexHueOklch(color, style.hueCycle.range)))
    result['--dsh-composer-beam-neg-gradient'] = strokeGradient(shiftedNeg)
    result['--dsh-composer-beam-alt-gradient'] = strokeGradient(shiftedPos)
    result['--dsh-composer-beam-inner-neg-gradient'] = innerGradient(shiftedNeg)
    result['--dsh-composer-beam-inner-alt-gradient'] = innerGradient(shiftedPos)
    result['--dsh-composer-beam-bloom-neg-gradient'] = haloGradient(shiftedNeg)
    result['--dsh-composer-beam-bloom-alt-gradient'] = haloGradient(shiftedPos)
    if (useTriPhase) {
      // Mid-phase holds the unshifted 0deg palette so large hue swings never cross-fade complementary colors into gray.
      result['--dsh-composer-beam-mid-gradient'] = strokeGradient(baseColors)
      result['--dsh-composer-beam-inner-mid-gradient'] = innerGradient(baseColors)
      result['--dsh-composer-beam-bloom-mid-gradient'] = haloGradient(baseColors)
    }
  }
  return result
}

/**
 * Render the pointer-inert optical running beam on the GPU compositor thread.
 * Uses a 5-state interruptible lifecycle (unmounted -> entering -> active ->
 * exiting -> unmounted) so idle sessions hold zero DOM/GPU layers while active
 * transitions smoothly ignite (320ms) and dissipate (420ms).
 */
const isBeamHidden = (): boolean => {
  if (typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return true
  return document.documentElement?.hasAttribute('data-dshd-window-hidden') === true
}

const isBeamDormant = (): boolean => {
  if (isBeamHidden()) return true
  return typeof document !== 'undefined' && typeof document.hasFocus === 'function' && !document.hasFocus()
}

export function ComposerBeam({ active, appearance }: {
  active: boolean
  appearance: ComposerBeamStyle
}) {
  const minimal = useMinimalMode()
  const [mediaReduced, setMediaReduced] = useState(() => prefersReducedMotion())
  const [hidden, setHidden] = useState(() => isBeamHidden())
  const [dormant, setDormant] = useState(() => isBeamDormant())
  const reduced = minimal || mediaReduced || prefersReducedMotion()
  const [phase, setPhase] = useState<BeamPhase>(() => (active && !reduced ? 'entering' : 'unmounted'))
  const [now, setNow] = useState(() => Date.now())
  const visible = !reduced && (active || phase !== 'unmounted')
  const style = useMemo(() => visible ? normalizeComposerBeamStyle(appearance) : null, [visible, appearance])
  const paint = useMemo(() => style === null ? undefined : variables(style, now), [style, now])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => { setMediaReduced(Boolean(mql?.matches)) }
    sync()
    if (typeof mql?.addEventListener === 'function') {
      mql.addEventListener('change', sync)
      return () => { mql.removeEventListener('change', sync) }
    }
    if (typeof mql?.addListener === 'function') {
      mql.addListener(sync)
      return () => { mql.removeListener(sync) }
    }
    return undefined
  }, [])

  useEffect(() => {
    if (!visible || typeof window === 'undefined' || typeof document === 'undefined') return
    const sync = () => {
      setHidden(isBeamHidden())
      setDormant(isBeamDormant())
    }
    sync()
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    document.addEventListener('visibilitychange', sync)
    let observer: MutationObserver | null = null
    if (typeof MutationObserver === 'function' && document.documentElement) {
      observer = new MutationObserver(sync)
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-dshd-window-hidden'],
      })
    }
    return () => {
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
      document.removeEventListener('visibilitychange', sync)
      observer?.disconnect()
    }
  }, [visible])

  useLayoutEffect(() => {
    if (reduced) {
      setPhase('unmounted')
      return
    }
    if (active) {
      setPhase(prev => (prev === 'active' ? 'active' : 'entering'))
      if (hidden) return undefined
      let inner = 0
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => { setPhase('active') })
      })
      return () => {
        cancelAnimationFrame(outer)
        cancelAnimationFrame(inner)
      }
    }
    setPhase(prev => (prev === 'unmounted' ? 'unmounted' : 'exiting'))
    return undefined
  }, [active, reduced, hidden])

  useEffect(() => {
    if (phase !== 'exiting') return
    const timer = window.setTimeout(() => { setPhase('unmounted') }, BEAM_EXIT_MS)
    return () => { window.clearTimeout(timer) }
  }, [phase])

  useEffect(() => {
    if (dormant || phase === 'unmounted' || !style?.night.enabled) return
    const update = () => { setNow(Date.now()) }
    update()
    const timer = window.setInterval(update, 60_000)
    return () => { window.clearInterval(timer) }
  }, [phase, style?.night.enabled, dormant])

  if (style === null) return null
  const renderedPhase: BeamPhase = phase === 'unmounted' ? 'entering' : phase
  const showHalo = style.bloom > 0 && style.glowBlur > 0
  const showHueCycle = style.hueCycle.enabled && style.hueCycle.range > 0
  const useTriPhase = showHueCycle && style.hueCycle.range > TRI_PHASE_HUE_THRESHOLD

  return (
    <div
      className={clsx(css.beamLayer, css.cardBeam)}
      data-composer-beam=""
      data-beam-phase={renderedPhase}
      data-beam-paused={dormant ? 'true' : undefined}
      data-beam-direction={style.direction}
      data-beam-mode={style.mode}
      data-beam-breathing={style.breathing.enabled ? 'on' : 'off'}
      data-beam-hue-cycle={showHueCycle ? 'on' : 'off'}
      data-beam-hue-phases={showHueCycle ? (useTriPhase ? '3' : '2') : '1'}
      style={paint}
      aria-hidden="true"
    >
      <span className={css.beamBreathingEnvelope}>
        {showHalo && (
          <span className={css.beamHalo}>
            <span className={css.beamHaloRotor} />
            {useTriPhase && <span className={css.beamHaloRotorMid} />}
            {showHueCycle && <span className={css.beamHaloRotorAlt} />}
          </span>
        )}
        <span className={css.beamInner}>
          <span className={css.beamInnerRotor} />
          {useTriPhase && <span className={css.beamInnerRotorMid} />}
          {showHueCycle && <span className={css.beamInnerRotorAlt} />}
        </span>
        <span className={css.beamStroke}>
          <span className={css.beamRotor} />
          {useTriPhase && <span className={css.beamRotorMid} />}
          {showHueCycle && <span className={css.beamRotorAlt} />}
        </span>
      </span>
    </div>
  )
}
