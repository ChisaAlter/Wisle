/**
 * Approved Prototype v2 ambient fluid backdrop engine orchestrator.
 *
 * Manages lifecycle, DPR-decoupled resolution budgets (`<= 131,072 px` @ 30 FPS
 * on standard GPUs, `<= 57,600 px` @ 15 FPS on low-power GPUs / Canvas2D fallback,
 * `<= 46,080 px` on `#dsh-gradient-preview`), timer-gated VSync rAF pacing,
 * smooth 1200ms blur decay / 600ms focus ramp, focus reconciliation,
 * MutationObserver / ResizeObserver synchronization, WebGL context loss recovery,
 * tainted-canvas node swapping, and immediate zero-rAF GPU teardown.
 */

import { createCanvas2DBackend, createWebGLBackend } from './ambient-fluid-backends.ts'
import {
  BACKDROP_ATTR_NAME,
  GRADIENT_BLUR_DECAY_MS,
  GRADIENT_BUSY_STEP_MS,
  GRADIENT_CLAUDE_STEP_MS,
  GRADIENT_FOCUS_RAMP_MS,
  GRADIENT_INITIAL_TIME_SEC,
  GRADIENT_LOW_POWER_MAX_PIXELS,
  GRADIENT_LOW_POWER_STEP_MS,
  GRADIENT_MAX_PIXELS,
  GRADIENT_STEP_MS,
  MINIMAL_ATTR_NAME,
  SKIN_ATTR_NAME,
  THEME_ATTR_NAME,
  WINDOW_HIDDEN_ATTR,
  computeAmbientSpeedRate,
  computeGradientBufferSize,
  isLowPowerGpu,
  resolveEffectiveSkin,
  resolveGradientPalette,
  sameGradientPalette,
  type AmbientFluidOptions,
  type AmbientFluidRenderer,
  type GradientBackend,
  type GradientConfigState,
  type GradientPalette,
} from './ambient-fluid-types.ts'

export {
  BACKGROUND_EFFECT_COLOR_SLOTS,
  BACKGROUND_EFFECT_VARIANTS,
  DEEPSEEK_GRADIENT_TOKENS,
  DEFAULT_BACKGROUND_EFFECT_COUNT,
  DEFAULT_BACKGROUND_EFFECT_SPEED,
  DEFAULT_BACKGROUND_EFFECT_VARIANT,
  GRADIENT_BASE_HEIGHT,
  GRADIENT_BASE_WIDTH,
  GRADIENT_BLUR_DECAY_MS,
  GRADIENT_BLUR_PAUSE_MS,
  GRADIENT_BUSY_STEP_MS,
  GRADIENT_CLAUDE_STEP_MS,
  GRADIENT_FOCUS_RAMP_MS,
  GRADIENT_LOW_POWER_MAX_PIXELS,
  GRADIENT_LOW_POWER_STEP_MS,
  GRADIENT_MAX_PIXELS,
  GRADIENT_PREVIEW_MAX_PIXELS,
  GRADIENT_STEP_MS,
  GRADIENT_THEME_TOKENS,
  MAX_BACKGROUND_EFFECT_COUNT,
  MAX_BACKGROUND_EFFECT_SPEED,
  MIN_BACKGROUND_EFFECT_COUNT,
  MIN_BACKGROUND_EFFECT_SPEED,
  NEUTRAL_BACKGROUND_EFFECT_SPEED,
  WINDOW_HIDDEN_ATTR,
  clampBackgroundEffectCount,
  clampBackgroundEffectSpeed,
  computeAmbientSpeedRate,
  computeGradientBufferSize,
  isBackgroundEffectColor,
  parseCssColorRgb01,
  resolveGradientPalette,
  sanitizeBackgroundEffectColors,
  type AmbientFluidOptions,
  type AmbientFluidRenderer,
  type BackgroundEffectPreview,
  type GradientConfigState,
  type GradientVariant,
} from './ambient-fluid-types.ts'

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
  let focused = true
  if (!preview && typeof document.hasFocus === 'function') {
    focused = document.hasFocus()
  }
  let sawExplicitBlur = false
  let velocityScale = focused ? 1 : 0
  let focusTransitionStartMs = 0
  let focusTransitionKind: 'idle' | 'decay' | 'ramp' = 'idle'
  let contextLost = false
  let canvasTainted = false
  let destroyed = false
  let elapsedSec = GRADIENT_INITIAL_TIME_SEC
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
      streamingActive = 'querySelector' in document
        && document.querySelector('[data-chat-running]') !== null
    }
    return streamingActive
  }

  const effectiveMaxPixels = (): number => {
    if (options.maxPixels !== undefined) return options.maxPixels
    if (isLowPowerGpu() || backend?.kind === '2d') {
      return Math.min(maxPixels, GRADIENT_LOW_POWER_MAX_PIXELS)
    }
    return maxPixels
  }

  const effectiveStepMs = (now?: number): number => {
    if (options.stepMs !== undefined) return options.stepMs
    let baseStep = GRADIENT_STEP_MS
    if (!preview && activeSkin() === 'claude') {
      baseStep = GRADIENT_CLAUDE_STEP_MS
    } else if (isLowPowerGpu() || backend?.kind === '2d') {
      baseStep = GRADIENT_LOW_POWER_STEP_MS
    }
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
    const { width, height } = computeGradientBufferSize(cssW, cssH, effectiveMaxPixels())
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
    velocityScale = focused ? 1 : 0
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
    if (backend !== null) syncBufferSize()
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
    } else if (!preview) {
      velocityScale = focused ? 1 : 0
    }

    if (lastTickMs > 0) {
      const dtSec = Math.min(0.25, Math.max(0, (now - lastTickMs) / 1000))
      const rate = computeAmbientSpeedRate(config.speed) * effectiveSpeedMultiplier() * velocityScale
      elapsedSec = (elapsedSec + dtSec * rate) % 3600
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

  const reconcileFocus = (): boolean => {
    if (preview || focused || sawExplicitBlur || typeof document.hasFocus !== 'function') return false
    if (!document.hasFocus()) return false
    focused = true
    focusTransitionKind = 'ramp'
    focusTransitionStartMs = nowMs()
    return true
  }

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      focusTransitionKind = 'idle'
      velocityScale = focused ? 1 : 0
    } else {
      reconcileFocus()
    }
    syncLoop(false)
  }

  const onWindowBlur = (): void => {
    if (preview || !focused) return
    focused = false
    sawExplicitBlur = true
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
    sawExplicitBlur = false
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
    if (reconcileFocus()) syncLoop(false)
  }

  const onPointerActivity = (): void => {
    if (reconcileFocus()) syncLoop(false)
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
    if (backend !== null) syncBufferSize()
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
    const paletteChanged = !sameGradientPalette(palette, nextPalette)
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
      const paletteChanged = !sameGradientPalette(palette, nextPalette)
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
      if (!sameGradientPalette(palette, nextPalette)) {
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

  let resizeObserver: ResizeObserver | null = null
  if (preview && typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(onResize)
    resizeObserver.observe(canvas.parentElement ?? canvas)
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  if (typeof window !== 'undefined') {
    if (!preview) {
      window.addEventListener('blur', onWindowBlur)
      window.addEventListener('focus', onWindowFocus)
      window.addEventListener('wheel', onScrollDefer, { passive: true })
      window.addEventListener('keydown', onKeyActivity, { passive: true })
      window.addEventListener('pointerdown', onPointerActivity, { passive: true })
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
      reconcileFocus()
      config = { ...next }
      const nextPalette = resolveGradientPalette(config)
      if (!sameGradientPalette(palette, nextPalette)) palette = nextPalette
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
      resizeObserver?.disconnect()
      resizeObserver = null
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (typeof window !== 'undefined') {
        if (!preview) {
          window.removeEventListener('blur', onWindowBlur)
          window.removeEventListener('focus', onWindowFocus)
          window.removeEventListener('wheel', onScrollDefer)
          window.removeEventListener('keydown', onKeyActivity)
          window.removeEventListener('pointerdown', onPointerActivity)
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
