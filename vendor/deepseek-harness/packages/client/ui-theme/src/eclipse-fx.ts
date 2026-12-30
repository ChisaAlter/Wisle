/**
 * Cinema Eclipse transition + persistent dark starfield overlay (`原版电影 + 保留星空`).
 *
 * Manages a shared fixed fullscreen canvas (`#dsh-eclipse-fx`) modeled on `cursor-fx.ts`:
 * - On `light -> dark` (1350ms), the 3D Moon glides across the track into totality,
 *   flips the theme cleanly under a transient `data-dsh-theme-flipping` guard (zero
 *   mid-grey flash), erupts into a logarithmic-spiral fiery orange/amber/gold black-hole
 *   accretion vortex centered on the Sun pole, cools through violet/indigo into starlight,
 *   and settles into a calm twinkling starfield across dark surfaces.
 * - On `dark -> light` (1150ms), the Moon uncovers an amber solar crescent, stars spin
 *   into spiral trails, the theme flips cleanly to light, and soft coral-rose streaks
 *   spiral outward and fade away before removing the canvas and releasing rAF (0fps).
 * - Automatically removes the layer and commits synchronously when `minimalMode` is on,
 *   when `prefers-reduced-motion: reduce` matches, or when `requestAnimationFrame` is
 *   unavailable. Pauses rAF on window blur / hidden tab while keeping stars on screen.
 */

/** Stable layer id so re-apply updates instead of stacking. */
export const ECLIPSE_FX_LAYER_ID = 'dsh-eclipse-fx'
/** Data attribute mirrored onto the layer canvas for themes/tests. */
export const ECLIPSE_FX_ATTR = 'data-dsh-eclipse-fx'
/** Transient root attribute suppressing CSS color/bg transitions during totality flip. */
export const ECLIPSE_THEME_FLIPPING_ATTR = 'data-dsh-theme-flipping'

// Only the transition covers the active dialog. Persistent stars sit just
// above the wallpaper-backed app (#root at 1), below floating controls.
const ECLIPSE_FX_Z_INDEX = { transition: 9998, ambient: 2 } as const
const DUR_LIGHT_TO_DARK_MS = 1350
const DUR_DARK_TO_LIGHT_MS = 1150
const TOTALITY_TO_DARK_P = 0.34
const TOTALITY_TO_LIGHT_P = 0.38
const VORTEX_PARTICLE_COUNT = 900
const AMBIENT_STAR_COUNT = 185

/** Screen-space anchor coordinates of the active toggle's Sun pole. */
export interface EclipseOrigin {
  /** Sun-pole viewport X coordinate in CSS pixels. */
  x: number
  /** Sun-pole viewport Y coordinate in CSS pixels. */
  y: number
  /** Sun disc radius in CSS pixels. */
  sunR: number
}

/** Frame-synchronized visual uniforms consumed by `<EclipseToggle>`. */
export interface EclipseVisualState {
  /** Moon track position: `0` = left (light), `1` = right (dark / total eclipse). */
  slide: number
  /** Track dark-surface blend: `0` = light recessed pill, `1` = dark graphite pill. */
  darkBlend: number
  /** Solar-eclipse corona intensity (`0`..`1.5`). */
  corona: number
  /** Warm amber crescent emergence boost during `dark -> light` (`0`..`1`). */
  emergence: number
  /** Elapsed shader time in seconds for organic corona shimmer. */
  timeSec: number
}

/** Options passed when triggering an eclipse theme transition. */
export interface EclipseTransitionOptions {
  /** Destination color scheme. */
  targetMode: 'light' | 'dark'
  /** Sun-pole coordinates for the vortex singularity; falls back to last known or center. */
  origin?: EclipseOrigin | null | undefined
  /** Callback that commits the theme change in `ThemeRuntime`. */
  onCommitTheme?: (() => void) | undefined
  /** Commit synchronously (used by `ColorSchemeTiles` to preserve immediate write contracts). */
  immediateCommit?: boolean | undefined
  /** Override minimal-mode degradation when invoked from a component before document sync. */
  minimalMode?: boolean | undefined
}

/** Current resolved theme state pushed from `applyAppearanceDocumentExtras`. */
export interface EclipseFxStateInput {
  /** Resolved active color scheme. */
  colorScheme: 'light' | 'dark'
  /** Minimal performance mode disables overlay canvas & transitions. */
  minimalMode: boolean
}

type VisualListener = (state: Readonly<EclipseVisualState>) => void

interface VortexParticle {
  r: number
  rNorm: number
  theta: number
  size: number
  speedScale: number
  hueSeed: number
  alphaBase: number
  pitchJitter: number
}

interface AmbientStar {
  nx: number
  ny: number
  rad: number
  alpha: number
  twinklePhase: number
  twinkleSpeed: number
  warm: boolean
  bright: boolean
}

const visual: EclipseVisualState = {
  slide: 0,
  darkBlend: 0,
  corona: 0,
  emergence: 0,
  timeSec: 0,
}

const visualListeners = new Set<VisualListener>()
const vortexParticles: VortexParticle[] = []
const ambientStars: AmbientStar[] = []

let canvas: HTMLCanvasElement | null = null
let ctx: CanvasRenderingContext2D | null = null
let vw = 0
let vh = 0
let vDpr = 1
let rafId = 0
let flipGuardRafId = 0
let lastFrameMs = 0
let startTimeMs = 0
let listenersBound = false

let currentScheme: 'light' | 'dark' = 'light'
let currentMinimal = false
let animating = false
let direction: 'to-dark' | 'to-light' = 'to-dark'
let transStartMs = 0
let transDuration = DUR_LIGHT_TO_DARK_MS
let transStartSlide = 0
let transStartDark = 0
let transStartEnergy = 0
let themeCommitted = true
let commitCallback: (() => void) | null = null

let originX = 0
let originY = 0
let sunBaseR = 14
let hasOrigin = false
let energy = 0
let starAlpha = 0
let lightStreakAlpha = 0

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

function easeOutQuart(t: number): number {
  return 1 - Math.pow(1 - clamp01(t), 4)
}

/** Accurate `cubic-bezier(0.22, 1, 0.36, 1)` (`--ds-ease-spring-smooth`). */
function easeSpringSmooth(t: number): number {
  const clamped = clamp01(t)
  let u = clamped
  for (let i = 0; i < 6; i += 1) {
    const iu = 1 - u
    const x = 3 * iu * iu * u * 0.22 + 3 * iu * u * u * 0.36 + u * u * u - clamped
    const dx = 3 * iu * iu * 0.22 + 6 * iu * u * (0.36 - 0.22) + 3 * u * u * (1 - 0.36)
    if (Math.abs(dx) < 1e-5) break
    u = clamp01(u - x / dx)
  }
  const iu = 1 - u
  return clamp01(3 * iu * iu * u + 3 * iu * u * u + u * u * u)
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function isWindowIdleHidden(): boolean {
  return document.visibilityState === 'hidden' || !document.hasFocus()
}

function hasRaf(): boolean {
  return typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
}

function notifyVisual(): void {
  for (const listener of visualListeners) {
    listener(visual)
  }
}

function setSettledVisual(scheme: 'light' | 'dark'): void {
  const isDark = scheme === 'dark'
  visual.slide = isDark ? 1 : 0
  visual.darkBlend = isDark ? 1 : 0
  visual.corona = isDark ? 1.0 : 0
  visual.emergence = 0
  energy = 0
  lightStreakAlpha = 0
  starAlpha = isDark && !currentMinimal && !prefersReducedMotion() ? 0.90 : 0
  notifyVisual()
}

function computeVisibleMaxR(ox: number, oy: number): number {
  return Math.max(
    Math.hypot(ox, oy),
    Math.hypot(vw - ox, oy),
    Math.hypot(ox, vh - oy),
    Math.hypot(vw - ox, vh - oy),
  )
}

function syncViewportSize(): void {
  if (typeof window === 'undefined') return
  vw = Math.max(1, window.innerWidth || 0)
  vh = Math.max(1, window.innerHeight || 0)
  vDpr = Math.min(window.devicePixelRatio || 1, 2)
  if (!hasOrigin) {
    originX = vw * 0.5
    originY = vh * 0.5
  }
  if (canvas !== null) {
    const w = Math.max(1, Math.round(vw * vDpr))
    const h = Math.max(1, Math.round(vh * vDpr))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
  }
}

function ensureAmbientStars(): void {
  if (ambientStars.length > 0) return
  for (let i = 0; i < AMBIENT_STAR_COUNT; i += 1) {
    const bright = Math.random() < 0.14
    ambientStars.push({
      nx: Math.random(),
      ny: Math.random(),
      rad: bright ? 1.2 + Math.random() * 0.8 : 0.85 + Math.random() * 0.72,
      alpha: bright ? 0.58 + Math.random() * 0.20 : 0.34 + Math.random() * 0.32,
      twinklePhase: Math.random() * Math.PI * 2,
      twinkleSpeed: 0.65 + Math.random() * 1.25,
      warm: Math.random() > 0.7,
      bright,
    })
  }
}

function seedVortexParticles(): void {
  vortexParticles.length = 0
  const minR = Math.max(14, sunBaseR * 1.15)
  const maxR = Math.max(minR * 4, computeVisibleMaxR(originX, originY) * 0.96)
  for (let i = 0; i < VORTEX_PARTICLE_COUNT; i += 1) {
    const u = Math.random()
    const rNorm = 0.04 + Math.pow(u, 1.32) * 0.92
    vortexParticles.push({
      r: lerp(minR * 1.1, maxR, rNorm),
      rNorm,
      theta: Math.random() * Math.PI * 2,
      size: 0.85 + Math.pow(Math.random(), 2.0) * 2.15,
      speedScale: 0.74 + Math.random() * 0.66,
      hueSeed: Math.random(),
      alphaBase: 0.50 + Math.random() * 0.48,
      pitchJitter: Math.random() - 0.5,
    })
  }
}

function mountLayer(phase: 'transition' | 'ambient'): void {
  const existing = document.getElementById(ECLIPSE_FX_LAYER_ID)
  if (existing instanceof HTMLCanvasElement) {
    canvas = existing
  } else {
    if (existing !== null) existing.remove()
    const el = document.createElement('canvas')
    el.id = ECLIPSE_FX_LAYER_ID
    el.setAttribute('aria-hidden', 'true')
    Object.assign(el.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100vh',
      pointerEvents: 'none',
    })
    document.body.appendChild(el)
    canvas = el
  }
  canvas.setAttribute(ECLIPSE_FX_ATTR, phase)
  canvas.style.zIndex = String(ECLIPSE_FX_Z_INDEX[phase])
  syncViewportSize()
  ctx ??= canvas.getContext('2d')
  ensureAmbientStars()
  bindWindowListeners()
}

function unmountLayer(): void {
  stopRaf()
  canvas?.remove()
  canvas = null
  ctx = null
}

function clearFlipGuard(): void {
  cancelFlipFrame()
  if (typeof document !== 'undefined') {
    document.documentElement.removeAttribute(ECLIPSE_THEME_FLIPPING_ATTR)
  }
}

function commitWithFlipGuard(callback: (() => void) | null): void {
  if (callback === null) return
  if (typeof document === 'undefined') {
    callback()
    return
  }
  const root = document.documentElement
  root.setAttribute(ECLIPSE_THEME_FLIPPING_ATTR, '')
  callback()
  // Force synchronous style flush so light/dark surfaces flip cleanly without grey lag.
  void root.offsetHeight
  cancelFlipFrame()
  if (hasRaf()) {
    flipGuardRafId = window.requestAnimationFrame(() => {
      flipGuardRafId = 0
      root.removeAttribute(ECLIPSE_THEME_FLIPPING_ATTR)
    })
  } else {
    root.removeAttribute(ECLIPSE_THEME_FLIPPING_ATTR)
  }
}

function cancelFlipFrame(): void {
  if (flipGuardRafId !== 0) {
    window.cancelAnimationFrame(flipGuardRafId)
    flipGuardRafId = 0
  }
}

function stopRaf(): void {
  if (rafId !== 0) {
    window.cancelAnimationFrame(rafId)
  }
  rafId = 0
}

function ensureRaf(): void {
  if (rafId !== 0 || !hasRaf()) return
  lastFrameMs = performance.now()
  if (startTimeMs === 0) startTimeMs = lastFrameMs
  rafId = window.requestAnimationFrame(tick)
}

function onWindowResize(): void {
  if (canvas === null) return
  syncViewportSize()
  if (animating) {
    seedVortexParticles()
  } else if (currentScheme === 'dark' && starAlpha > 0.01) {
    renderFrame(0.016, (performance.now() - startTimeMs) * 0.001)
  }
}

function onWindowVisibilityOrFocus(): void {
  if (currentMinimal || prefersReducedMotion()) return
  if (isWindowIdleHidden()) {
    if (!animating) stopRaf()
    return
  }
  if (animating || (currentScheme === 'dark' && starAlpha > 0.01)) {
    mountLayer(animating ? 'transition' : 'ambient')
    ensureRaf()
  }
}

function bindWindowListeners(): void {
  if (listenersBound) return
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('focus', onWindowVisibilityOrFocus)
  window.addEventListener('blur', onWindowVisibilityOrFocus)
  document.addEventListener('visibilitychange', onWindowVisibilityOrFocus)
  listenersBound = true
}

function unbindWindowListeners(): void {
  if (!listenersBound) return
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('focus', onWindowVisibilityOrFocus)
  window.removeEventListener('blur', onWindowVisibilityOrFocus)
  document.removeEventListener('visibilitychange', onWindowVisibilityOrFocus)
  listenersBound = false
}

/** Thermodynamic cinema color ramp: vermilion/orange/gold -> violet/indigo -> cool starlight. */
function cinemaVortexColor(heat: number, hueSeed: number, isLightBg: boolean): string {
  if (isLightBg) {
    const r = Math.round(lerp(236, 224, hueSeed))
    const g = Math.round(lerp(106, 152, hueSeed))
    const b = Math.round(lerp(132, 108, hueSeed))
    return `rgba(${r},${g},${b},`
  }
  if (heat > 0.56) {
    const k = clamp01((heat - 0.56) / 0.44)
    if (hueSeed < 0.34) {
      // Blazing vermilion -> fiery orange
      return `rgba(255,${Math.round(lerp(82, 152, k))},${Math.round(lerp(36, 62, k))},`
    }
    if (hueSeed < 0.72) {
      // Amber-gold core streaks
      return `rgba(255,${Math.round(lerp(138, 214, k))},${Math.round(lerp(62, 126, k))},`
    }
    // White-hot accretion highlights
    return `rgba(${Math.round(lerp(248, 255, k))},${Math.round(lerp(178, 238, k))},${Math.round(lerp(156, 220, k))},`
  }
  if (heat > 0.22) {
    const k = clamp01((heat - 0.22) / 0.34)
    if (hueSeed < 0.55) {
      // Fiery orange cooling through electric violet/indigo
      return `rgba(${Math.round(lerp(136, 252, k))},${Math.round(lerp(128, 96, k))},${Math.round(lerp(255, 114, k))},`
    }
    return `rgba(${Math.round(lerp(158, 238, k))},${Math.round(lerp(168, 138, k))},${Math.round(lerp(255, 206, k))},`
  }
  return hueSeed > 0.7 ? 'rgba(246,236,222,' : 'rgba(218,230,255,'
}

function drawAmbientStars(context: CanvasRenderingContext2D, timeSec: number, alphaScale: number, minClearR: number): void {
  if (alphaScale <= 0.008) return
  context.globalCompositeOperation = 'source-over'
  for (const s of ambientStars) {
    const x = s.nx * vw
    const y = s.ny * vh
    const dist = Math.hypot(x - originX, y - originY)
    const mask = hasOrigin ? smoothstep(minClearR * 0.9, minClearR * 1.75, dist) : 1
    if (mask <= 0.02) continue

    const twinkle = 0.72 + 0.28 * Math.sin(timeSec * s.twinkleSpeed + s.twinklePhase)
    const a = clamp01(s.alpha * twinkle * alphaScale * mask)
    if (a <= 0.015) continue

    const rgb = s.warm ? '248,238,220' : '220,232,255'
    if (s.bright) {
      const g = context.createRadialGradient(x, y, 0, x, y, s.rad * 2.6)
      g.addColorStop(0, `rgba(${rgb},${(a * 0.52).toFixed(3)})`)
      g.addColorStop(1, `rgba(${rgb},0)`)
      context.fillStyle = g
      context.beginPath()
      context.arc(x, y, s.rad * 2.6, 0, Math.PI * 2)
      context.fill()
    }
    context.fillStyle = `rgba(${rgb},${a.toFixed(3)})`
    context.beginPath()
    context.arc(x, y, s.rad, 0, Math.PI * 2)
    context.fill()
  }
}

function renderFrame(dtSec: number, timeSec: number): void {
  if (ctx === null || canvas === null) return
  const context = ctx
  context.save()
  context.setTransform(vDpr, 0, 0, vDpr, 0, 0)
  context.clearRect(0, 0, vw, vh)

  const isLightBg = currentScheme === 'light'
  const minR = Math.max(14, sunBaseR * 1.15)
  const maxR = Math.max(minR * 4, computeVisibleMaxR(originX, originY) * 0.96)

  // 1. Persistent twinkling dark starfield (`保留星空`)
  if (!isLightBg && starAlpha > 0.008) {
    drawAmbientStars(context, timeSec, starAlpha, minR)
  }

  // 2. Logarithmic-spiral black-hole accretion vortex (`原版电影`)
  const vortexAlpha = isLightBg
    ? lightStreakAlpha
    : clamp01(energy * 1.38)

  if (vortexAlpha > 0.008 && energy > 0.006) {
    if (!isLightBg) {
      const auraR = Math.max(180, Math.min(vw, vh) * 0.48)
      const aura = context.createRadialGradient(originX, originY, minR * 0.85, originX, originY, auraR)
      const warmMix = clamp01((energy - 0.18) / 0.6)
      aura.addColorStop(0, `rgba(255, 134, 52, ${(0.22 * energy * warmMix + 0.08 * energy).toFixed(3)})`)
      aura.addColorStop(0.28, `rgba(176, 76, 148, ${(0.13 * energy).toFixed(3)})`)
      aura.addColorStop(0.62, `rgba(92, 64, 178, ${(0.06 * energy).toFixed(3)})`)
      aura.addColorStop(1, 'rgba(0, 0, 0, 0)')
      context.globalCompositeOperation = 'lighter'
      context.fillStyle = aura
      context.fillRect(0, 0, vw, vh)
    }

    context.globalCompositeOperation = isLightBg ? 'source-over' : 'lighter'
    context.lineCap = 'round'
    context.lineJoin = 'round'

    const swirlDir = direction === 'to-dark' ? 1 : -1
    const r0 = Math.max(52, Math.min(vw, vh) * 0.15)
    // ~20–26 degree logarithmic spiral pitch (tan(23°) ≈ 0.4245)
    const basePitch = 0.4245

    for (const p of vortexParticles) {
      const omega = (energy * 4.8 * p.speedScale) / (Math.pow(p.r / r0, 0.62) + 0.34)
      p.theta += omega * swirlDir * dtSec

      if (direction === 'to-dark') {
        p.r -= energy * (38 + 110 / (p.r / r0 + 0.32)) * p.speedScale * dtSec
        if (p.r < minR) {
          p.r = lerp(maxR * 0.35, maxR * 0.92, Math.random())
          p.theta = Math.random() * Math.PI * 2
        }
      } else {
        p.r += energy * (60 + 100 * p.rNorm) * p.speedScale * dtSec
        if (p.r > maxR) {
          p.r = lerp(minR * 1.25, maxR * 0.48, Math.random())
          p.theta = Math.random() * Math.PI * 2
        }
      }

      if (p.r < minR || p.r > maxR) continue
      p.rNorm = clamp01((p.r - minR) / Math.max(1, maxR - minR))

      const innerFade = smoothstep(minR, minR * 1.65, p.r)
      const outerFade = 1 - smoothstep(maxR * 0.78, maxR, p.r)
      const heat = clamp01(energy * (0.90 + 0.35 * (1 - p.rNorm)))
      const a = clamp01(
        p.alphaBase * vortexAlpha * innerFade * outerFade * (isLightBg ? 0.56 : lerp(0.76, 1.0, heat)),
      )
      if (a < 0.012) continue

      const segSpan = Math.min(0.62, omega * 0.14)
      const colorPrefix = cinemaVortexColor(heat, p.hueSeed, isLightBg)

      if (segSpan > 0.015) {
        const pitch = basePitch + p.pitchJitter * 0.10 // ~20°..26°
        const radSign = direction === 'to-dark' ? 1 : -1
        context.strokeStyle = `${colorPrefix}${a.toFixed(3)})`
        context.lineWidth = p.size * lerp(0.75, 1.38, heat)
        context.beginPath()
        for (let s = 0; s <= 4; s += 1) {
          const back = 1 - s / 4
          const ang = p.theta - swirlDir * segSpan * back
          const rad = Math.max(minR * 0.9, p.r * Math.exp(radSign * pitch * segSpan * back))
          const x = originX + Math.cos(ang) * rad
          const y = originY + Math.sin(ang) * rad
          if (s === 0) context.moveTo(x, y)
          else context.lineTo(x, y)
        }
        context.stroke()
      } else {
        const x = originX + Math.cos(p.theta) * p.r
        const y = originY + Math.sin(p.theta) * p.r
        context.fillStyle = `${colorPrefix}${a.toFixed(3)})`
        context.beginPath()
        context.arc(x, y, p.size * 0.78, 0, Math.PI * 2)
        context.fill()
      }
    }
  }

  context.restore()
}

function finishTransition(): void {
  animating = false
  commitCallback = null
  themeCommitted = true
  setSettledVisual(currentScheme)
  if (currentScheme === 'dark' && !currentMinimal && !prefersReducedMotion()) {
    mountLayer('ambient')
    if (!isWindowIdleHidden()) {
      renderFrame(0.016, visual.timeSec)
      ensureRaf()
    }
  } else {
    unmountLayer()
  }
}

function tick(now: number): void {
  rafId = 0
  if (currentMinimal || prefersReducedMotion()) {
    if (commitCallback !== null && !themeCommitted) {
      const cb = commitCallback
      commitCallback = null
      themeCommitted = true
      cb()
    }
    animating = false
    setSettledVisual(currentScheme)
    unmountLayer()
    return
  }

  const dtSec = Math.min(0.05, Math.max(0.001, (now - lastFrameMs) * 0.001))
  lastFrameMs = now
  visual.timeSec = (now - startTimeMs) * 0.001

  if (animating) {
    const p = clamp01((now - transStartMs) / transDuration)

    if (direction === 'to-dark') {
      const slideT = easeSpringSmooth(clamp01(p / TOTALITY_TO_DARK_P))
      visual.slide = lerp(transStartSlide, 1.0, slideT)

      if (p >= TOTALITY_TO_DARK_P && !themeCommitted) {
        themeCommitted = true
        currentScheme = 'dark'
        const cb = commitCallback
        commitCallback = null
        commitWithFlipGuard(cb)
      }

      visual.darkBlend = lerp(transStartDark, 1.0, smoothstep(TOTALITY_TO_DARK_P - 0.02, 0.44, p))
      const flare = Math.exp(-Math.pow((p - 0.42) / 0.11, 2)) * 0.52
      visual.corona = smoothstep(0.32, 0.42, p) * (1.0 + flare)
      visual.emergence = 0

      // Extended fiery accretion plateau (0.34..0.64) -> violet/indigo cool (0.64..0.90) -> stars (0.90..1.00)
      if (p < TOTALITY_TO_DARK_P) {
        energy = lerp(transStartEnergy, 0.24, smoothstep(0.08, TOTALITY_TO_DARK_P, p))
      } else if (p < 0.42) {
        energy = lerp(0.24, 1.0, easeOutQuart((p - TOTALITY_TO_DARK_P) / 0.08))
      } else if (p < 0.64) {
        // Hold blazing accretion swirl plateau across 0.42..0.64
        energy = lerp(1.0, 0.84, (p - 0.42) / 0.22)
      } else if (p < 0.90) {
        const cool = (p - 0.64) / 0.26
        energy = lerp(0.84, 0.14, cool * cool * 0.5 + cool * 0.5)
      } else {
        energy = 0.14 * (1 - smoothstep(0.90, 1.0, p))
      }

      starAlpha = smoothstep(0.58, 0.94, p) * 0.90
      lightStreakAlpha = 0
    } else {
      // Dark -> Light (1150ms)
      const slideT = easeSpringSmooth(clamp01(p / 0.56))
      visual.slide = lerp(transStartSlide, 0.0, slideT)
      visual.emergence = Math.sin(clamp01((p - 0.04) / 0.56) * Math.PI) * 0.96

      if (p >= TOTALITY_TO_LIGHT_P && !themeCommitted) {
        themeCommitted = true
        currentScheme = 'light'
        const cb = commitCallback
        commitCallback = null
        commitWithFlipGuard(cb)
      }

      visual.darkBlend = lerp(transStartDark, 0.0, smoothstep(0.35, 0.50, p))
      visual.corona = (1 - smoothstep(0.08, 0.44, p)) * 1.0

      if (p < TOTALITY_TO_LIGHT_P) {
        energy = lerp(transStartEnergy, 0.68, easeOutQuart(p / TOTALITY_TO_LIGHT_P))
        starAlpha = lerp(0.90, 0.55, p / TOTALITY_TO_LIGHT_P)
        lightStreakAlpha = 0
      } else {
        const dec = (p - TOTALITY_TO_LIGHT_P) / (1 - TOTALITY_TO_LIGHT_P)
        energy = Math.pow(1 - dec, 1.75) * 0.68
        starAlpha = 0
        lightStreakAlpha = (1 - easeOutQuart(dec)) * 0.85
      }
    }

    notifyVisual()
    renderFrame(dtSec, visual.timeSec)

    if (p >= 1) {
      finishTransition()
      return
    }
    rafId = window.requestAnimationFrame(tick)
    return
  }

  // Persistent dark-sky twinkling starfield (`保留星空`)
  if (currentScheme === 'dark' && !isWindowIdleHidden()) {
    starAlpha = 0.90
    renderFrame(dtSec, visual.timeSec)
    rafId = window.requestAnimationFrame(tick)
  }
}

/** Read current frame-synchronized eclipse visual uniforms. */
export function getEclipseVisualState(): Readonly<EclipseVisualState> {
  return visual
}

/**
 * Subscribe to eclipse visual uniform updates (Moon slide, track blend, corona, emergence).
 * @param listener - invoked whenever visual state advances.
 * @returns unsubscribe callback.
 */
export function subscribeEclipseVisual(listener: VisualListener): () => void {
  visualListeners.add(listener)
  return () => {
    visualListeners.delete(listener)
  }
}

/**
 * Launch a cinema eclipse theme transition (`原版电影 + 保留星空`).
 * Degrades cleanly to an immediate commit with zero DOM residue under `minimalMode`,
 * `prefers-reduced-motion: reduce`, or environments without `requestAnimationFrame`.
 * @param options - target scheme, optional Sun-pole origin, commit callback, and sync mode.
 */
export function triggerEclipseTransition(options: EclipseTransitionOptions): void {
  const { targetMode, origin, onCommitTheme, immediateCommit = false, minimalMode } = options
  if (origin !== null && origin !== undefined) {
    originX = origin.x
    originY = origin.y
    sunBaseR = origin.sunR
    hasOrigin = true
  } else if (typeof window !== 'undefined' && !hasOrigin) {
    originX = (window.innerWidth || 0) * 0.5
    originY = (window.innerHeight || 0) * 0.5
  }

  const degraded = (minimalMode ?? currentMinimal) || prefersReducedMotion() || !hasRaf() || typeof document === 'undefined'
  if (degraded) {
    animating = false
    commitCallback = null
    themeCommitted = true
    currentScheme = targetMode
    clearFlipGuard()
    if (onCommitTheme !== undefined) onCommitTheme()
    setSettledVisual(targetMode)
    unmountLayer()
    return
  }

  mountLayer('transition')
  if (origin === null || origin === undefined) {
    originX = vw * 0.5
    originY = vh * 0.5
    hasOrigin = true
  }
  seedVortexParticles()

  const now = performance.now()
  if (startTimeMs === 0) startTimeMs = now
  direction = targetMode === 'dark' ? 'to-dark' : 'to-light'
  transDuration = targetMode === 'dark' ? DUR_LIGHT_TO_DARK_MS : DUR_DARK_TO_LIGHT_MS
  transStartSlide = visual.slide
  transStartDark = visual.darkBlend
  transStartEnergy = energy
  animating = true

  if (immediateCommit) {
    // Commit synchronously (preserves existing ColorSchemeTiles tests) and start at totality burst.
    themeCommitted = true
    commitCallback = null
    currentScheme = targetMode
    if (onCommitTheme !== undefined) commitWithFlipGuard(onCommitTheme)
    const startP = targetMode === 'dark' ? TOTALITY_TO_DARK_P : TOTALITY_TO_LIGHT_P
    transStartMs = now - startP * transDuration
    transStartSlide = targetMode === 'dark' ? 1 : 0
    transStartDark = targetMode === 'dark' ? 1 : 0
    transStartEnergy = targetMode === 'dark' ? 0.24 : 0.68
    visual.slide = transStartSlide
    visual.darkBlend = transStartDark
    visual.corona = targetMode === 'dark' ? 1.0 : 0.0
    visual.emergence = targetMode === 'light' ? 0.45 : 0
    energy = transStartEnergy
    notifyVisual()
  } else {
    themeCommitted = currentScheme === targetMode
    commitCallback = themeCommitted ? null : (onCommitTheme ?? null)
    transStartMs = now
  }

  if (direction === 'to-light' && starAlpha < 0.35 && !immediateCommit) {
    starAlpha = 0.72
  }
  ensureRaf()
}

/**
 * Sync the persistent dark starfield and minimal-mode teardown with `applyAppearanceDocumentExtras`.
 * Does not interrupt an in-flight transition whose own totality commit changed `colorScheme`.
 * @param input - resolved color scheme and minimal-mode flag.
 */
export function applyEclipseFxState(input: EclipseFxStateInput): void {
  const { colorScheme, minimalMode } = input
  currentMinimal = minimalMode
  currentScheme = colorScheme

  if (typeof document === 'undefined' || minimalMode || prefersReducedMotion()) {
    animating = false
    commitCallback = null
    themeCommitted = true
    setSettledVisual(colorScheme)
    unmountLayer()
    return
  }

  if (animating) {
    // Keep the running eclipse vortex uninterrupted when its totality commit publishes.
    return
  }

  setSettledVisual(colorScheme)
  if (colorScheme === 'dark') {
    mountLayer('ambient')
    if (!isWindowIdleHidden()) {
      renderFrame(0.016, visual.timeSec)
      ensureRaf()
    }
  } else {
    unmountLayer()
  }
}

/** Remove the fullscreen overlay, clear flip guards, stop rAF, and detach listeners. */
export function disposeEclipseFxLayer(): void {
  animating = false
  commitCallback = null
  themeCommitted = true
  clearFlipGuard()
  unmountLayer()
  unbindWindowListeners()
  hasOrigin = false
  energy = 0
  starAlpha = 0
  lightStreakAlpha = 0
}
