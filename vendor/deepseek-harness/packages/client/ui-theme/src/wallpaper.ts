/**
 * Wallpaper extras: data-URL validation, DPR-aware tiered pre-baked wallpaper
 * canvas (with edge-clamped bleed & progressive drag baking), surface mixing,
 * and orchestration of the next-gen ambient fluid backdrop engine.
 */

import { DEFAULT_GLASS_OPACITY, type ThemeTokens } from './theme-family.ts'
import {
  BACKGROUND_EFFECT_VARIANTS,
  DEFAULT_BACKGROUND_EFFECT_COUNT,
  DEFAULT_BACKGROUND_EFFECT_SPEED,
  DEFAULT_BACKGROUND_EFFECT_VARIANT,
  NEUTRAL_BACKGROUND_EFFECT_SPEED,
  clampBackgroundEffectCount,
  clampBackgroundEffectSpeed,
  createAmbientFluidRenderer,
  sanitizeBackgroundEffectColors,
  type AmbientFluidRenderer,
  type GradientConfigState,
  type GradientVariant,
} from './ambient-fluid.ts'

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
  createAmbientFluidRenderer,
  isBackgroundEffectColor,
  sanitizeBackgroundEffectColors,
  type AmbientFluidOptions,
  type AmbientFluidRenderer,
  type BackgroundEffectPreview,
  type GradientConfigState,
  type GradientVariant,
} from './ambient-fluid.ts'

/** Lowest wallpaper blur/pixelate the settings slider accepts (percent). */
export const MIN_WALLPAPER_EFFECT = 0
/** Highest wallpaper blur/pixelate the settings slider accepts (percent). */
export const MAX_WALLPAPER_EFFECT = 100
/** Default wallpaper blur/pixelate (percent). */
export const DEFAULT_WALLPAPER_EFFECT = 0
/** Wallpaper effect slider step (percent). */
export const WALLPAPER_EFFECT_STEP = 1

/** Longest data URL accepted in the Host section (keeps settings.yaml bounded). */
export const MAX_WALLPAPER_DATA_URL_CHARS = 1_800_000

/** Maximum local or proxied wallpaper file size before decoding. */
export const MAX_WALLPAPER_FILE_BYTES = 12 * 1024 * 1024

/** Longest source edge kept when encoding a picked file (QHD / HiDPI crispness). */
export const MAX_WALLPAPER_EDGE = 2560

/** Floor / interactive-drag edge cap when pre-baking deeply blurred static wallpapers. */
export const MAX_WALLPAPER_PREBAKE_EDGE = 960

/** Maximum physical edge rendered for sharp HiDPI (4K) static wallpapers. */
export const MAX_WALLPAPER_HIGH_RES_EDGE = 3840
/** Maximum physical edge on integrated / low-power GPUs to bound VRAM backing stores. */
export const MAX_WALLPAPER_LOW_POWER_EDGE = 1920

function isLowPowerGpuWallpaper(): boolean {
  const desktop = (globalThis as { dshDesktop?: { renderHints?: { lowPowerGpu?: unknown } } }).dshDesktop
  return desktop?.renderHints?.lowPowerGpu === true
}

/** Resize debounce (ms) before re-baking the static wallpaper bitmap. */
export const WALLPAPER_RESIZE_DEBOUNCE_MS = 200

/** Idle settle delay (ms) after interactive blur-drag before upgrading to full HiDPI bake. */
export const WALLPAPER_SETTLE_BAKE_MS = 120

/** Fixed layer that paints the wallpaper behind `#root`. */
export const WALLPAPER_LAYER_ID = 'dsh-wallpaper'

/** Inner canvas that carries the cover-cropped (optionally pre-blurred / pixelated) bitmap. */
export const WALLPAPER_INNER_ID = 'dsh-wallpaper-inner'

/** Bleed (px per side) around the viewport so blur has no edge halo. */
export const WALLPAPER_BLEED = 48

/** Root attribute flipped on while a wallpaper is live. */
export const WALLPAPER_ATTR = 'data-dsh-wallpaper'

/** Ambient gradient element inside the shared fixed layer. */
export const GRADIENT_LAYER_ID = 'dsh-gradient'

/**
 * Legacy blurred bloom container ID retained for export compatibility.
 * The ambient fluid engine renders onto {@link GRADIENT_CANVAS_ID} instead.
 */
export const GRADIENT_BLOBS_ID = 'dsh-gradient-blobs'

/** Single DPR-decoupled analytic canvas driving the ambient fluid backdrop. */
export const GRADIENT_CANVAS_ID = 'dsh-gradient-canvas'

/** Root attribute flipped on while the gradient backdrop effect is live. */
export const GRADIENT_ATTR = 'data-dsh-gradient'

/**
 * Root attribute flipped on while the transparent theme is effective (the
 * flag is on and a wallpaper is live). The stylesheet drops the wallpaper
 * dim mask under it so the image colors show through unmasked.
 */
export const TRANSPARENT_ATTR = 'data-dsh-transparent'

/**
 * Root attribute flipped on while a native window material (`acrylic` or
 * `crystal`) is effective. The desktop preload mirrors it to the main process
 * and the stylesheet keeps the page canvas transparent so the frame shows through.
 */
export const WINDOW_MATERIAL_ATTR = 'data-dsh-window-material'

/** Solidity fed into surface mixing while the transparent theme is effective. */
export const TRANSPARENT_GLASS_SOLIDITY = 0

/** Lowest terminal pane solidity the Appearance slider offers. */
export const MIN_TERMINAL_OPACITY = 40
/** Highest terminal pane solidity the Appearance slider offers. */
export const MAX_TERMINAL_OPACITY = 100
/** Recommended minimum terminal pane solidity while a backdrop is live. */
export const TERMINAL_PANE_MIN_SOLIDITY = 75
/** Shipped terminal pane solidity: the readability bound. */
export const DEFAULT_TERMINAL_OPACITY = TERMINAL_PANE_MIN_SOLIDITY

/** Frosted-glass blur percent raised once when the transparent theme activates. */
export const TRANSPARENT_MIN_BLUR = 20

/** Maximum legacy canvas fill percent while a wallpaper is mixed. */
export const MAX_WALLPAPER_CANVAS_SOLIDITY = 45

/** Glass opacity at or above which Appearance hints that the wallpaper is covered. */
export const WALLPAPER_HIGH_GLASS_HINT = 90

/** Inline custom-property names the color slots write onto `#dsh-gradient`. */
const GRADIENT_COLOR_VARS = [
  '--dsh-gradient-start',
  '--dsh-gradient-end',
  '--dsh-gradient-1',
  '--dsh-gradient-2',
  '--dsh-gradient-3',
  '--dsh-gradient-4',
  '--dsh-gradient-5',
] as const

const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])
const DATA_URL = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Z0-9+/=\s]+$/i

/** Clamp a wallpaper effect percent into the slider range (0–100). */
export function clampWallpaperEffect(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WALLPAPER_EFFECT
  return Math.min(MAX_WALLPAPER_EFFECT, Math.max(MIN_WALLPAPER_EFFECT, Math.round(value)))
}

/** Map the blur slider (0–100) to a CSS blur radius (0–40px). */
export function wallpaperBlurPx(percent: number): number {
  return (clampWallpaperEffect(percent) / MAX_WALLPAPER_EFFECT) * 40
}

/** Map the pixelate slider (0–100) to a scale factor >= 1. */
export function wallpaperPixelFactor(percent: number): number {
  const clamped = clampWallpaperEffect(percent)
  return clamped <= 0 ? 1 : 1 + (clamped / MAX_WALLPAPER_EFFECT) * 19
}

/**
 * Compute the Nyquist-calibrated maximum pre-bake edge length for a static
 * wallpaper given its CSS blur radius.
 * - `blurPx === 0`: full physical HiDPI up to 3840px.
 * - `blurPx > 0`: smooth continuous curve `round(2880 / (1 + 0.11 * blurPx))`
 *   clamped to `[960, 3840]`, preserving crisp bokeh at light blur while
 *   keeping heavy blur fast and memory-light.
 */
export function adaptiveWallpaperEdgeCap(blurPx: number): number {
  if (!Number.isFinite(blurPx) || blurPx <= 0) return MAX_WALLPAPER_HIGH_RES_EDGE
  return Math.min(
    MAX_WALLPAPER_HIGH_RES_EDGE,
    Math.max(MAX_WALLPAPER_PREBAKE_EDGE, Math.round(2880 / (1 + 0.11 * blurPx))),
  )
}

/**
 * Compute DPR-aware physical bitmap dimensions for the static wallpaper canvas,
 * never upscaling past the source image resolution.
 */
export function computeWallpaperBitmapSize(
  cssWidth: number,
  cssHeight: number,
  dpr: number,
  sourceWidth: number,
  sourceHeight: number,
  factor: number,
  blurPx: number,
  interactive = false,
): { width: number; height: number } {
  const safeDpr = Number.isFinite(dpr) ? Math.min(3, Math.max(1, dpr)) : 1
  if (factor > 1) {
    // Pixelated mode deliberately quantizes in CSS pixels so block size stays uniform across DPIs.
    const baseW = Math.max(1, Math.round(cssWidth / factor))
    const baseH = Math.max(1, Math.round(cssHeight / factor))
    if (blurPx <= 0) return { width: baseW, height: baseH }
    const cap = interactive ? MAX_WALLPAPER_PREBAKE_EDGE : adaptiveWallpaperEdgeCap(blurPx)
    const s = Math.min(1, cap / Math.max(baseW, baseH))
    return { width: Math.max(1, Math.round(baseW * s)), height: Math.max(1, Math.round(baseH * s)) }
  }
  const physW = Math.max(1, Math.round(cssWidth * safeDpr))
  const physH = Math.max(1, Math.round(cssHeight * safeDpr))
  const baseCap = interactive && blurPx > 0
    ? Math.min(MAX_WALLPAPER_PREBAKE_EDGE, adaptiveWallpaperEdgeCap(blurPx))
    : adaptiveWallpaperEdgeCap(blurPx)
  const edgeCap = isLowPowerGpuWallpaper()
    ? Math.min(baseCap, MAX_WALLPAPER_LOW_POWER_EDGE)
    : baseCap
  const sourceCap = Math.max(1, Math.max(sourceWidth, sourceHeight))
  const effectiveCap = Math.min(edgeCap, sourceCap)
  const scale = Math.min(1, effectiveCap / Math.max(physW, physH))
  return {
    width: Math.max(1, Math.round(physW * scale)),
    height: Math.max(1, Math.round(physH * scale)),
  }
}

/** Accept only raster image data URLs that fit the Host size cap. */
export function isWallpaperDataUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.length > MAX_WALLPAPER_DATA_URL_CHARS) return false
  return DATA_URL.test(value)
}

/** Default decode/offscreen-canvas timeout (ms) before failing closed. */
const DEFAULT_IMAGE_TIMEOUT_MS = 200
const DEFAULT_CROP_TIMEOUT_MS = 1000
const WALLPAPER_DECODE_TIMEOUT_MS = 10_000

/** Read a File as a data URL, aborting cleanly if signalled. */
export function readFileAsDataUrl(file: File, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const reader = new FileReader()
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
      reader.onload = null
      reader.onerror = null
      reader.onabort = null
    }
    const onAbort = (): void => {
      cleanup()
      try { reader.abort() } catch { /* ignore aborted reader */ }
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    reader.onload = () => {
      cleanup()
      resolve(typeof reader.result === 'string' ? reader.result : '')
    }
    reader.onerror = () => {
      cleanup()
      reject(reader.error ?? new Error('read failed'))
    }
    reader.onabort = () => {
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    reader.readAsDataURL(file)
  })
}

function releaseImageElement(image: HTMLImageElement): void {
  image.onload = null
  image.onerror = null
  if (typeof (image as Partial<HTMLImageElement>).removeAttribute === 'function') {
    image.removeAttribute('src')
  }
}

function createImageSettler(
  image: HTMLImageElement,
  timeoutMs: number,
  resolve: (value: string | null) => void,
  signal?: AbortSignal,
): (value: string | null) => void {
  let settled = false
  const finish = (value: string | null): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    releaseImageElement(image)
    resolve(value)
  }
  const onAbort = (): void => { finish(null) }
  const timer = setTimeout(() => { finish(null) }, timeoutMs)
  if (signal?.aborted) {
    finish(null)
    return finish
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  return finish
}

/**
 * Decode an image source into an `ImageBitmap` with explicit timeout and
 * `AbortSignal` race guards. Callers own `.close()` on any returned bitmap;
 * aborted or timed-out late resolutions are closed automatically.
 */
export async function decodeWallpaperBitmap(
  source: ImageBitmapSource,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ImageBitmap | null> {
  const signal = options?.signal
  const timeoutMs = options?.timeoutMs ?? WALLPAPER_DECODE_TIMEOUT_MS
  if (signal?.aborted) return null
  if (typeof createImageBitmap !== 'function') {
    if (
      typeof Blob !== 'undefined'
      && source instanceof Blob
      && typeof URL !== 'undefined'
      && typeof URL.createObjectURL === 'function'
      && typeof URL.revokeObjectURL === 'function'
    ) {
      const objectUrl = URL.createObjectURL(source)
      try {
        await downscaleWallpaper(objectUrl, signal === undefined ? { timeoutMs } : { signal, timeoutMs })
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    }
    return null
  }

  let timedOut = false
  const state: { timer: ReturnType<typeof setTimeout> | null; bitmap: ImageBitmap | null } = {
    timer: null,
    bitmap: null,
  }

  const abortPromise = new Promise<null>((resolve) => {
    const cleanup = (): void => {
      if (state.timer !== null) {
        clearTimeout(state.timer)
        state.timer = null
      }
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      resolve(null)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    state.timer = setTimeout(() => {
      timedOut = true
      cleanup()
      resolve(null)
    }, timeoutMs)
  })

  try {
    const decodePromise = createImageBitmap(source).then((result) => {
      if (signal?.aborted || timedOut) {
        try { result.close() } catch { /* ignore */ }
        return null
      }
      state.bitmap = result
      return result
    })
    const winner = await Promise.race([decodePromise, abortPromise])
    if (winner === null && state.bitmap !== null) {
      try { state.bitmap.close() } catch { /* ignore */ }
      state.bitmap = null
    }
    return winner
  } catch {
    if (state.bitmap !== null) {
      try { state.bitmap.close() } catch { /* ignore */ }
    }
    return null
  } finally {
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }
}

function resetCanvasBuffer(canvas: HTMLCanvasElement): void {
  canvas.width = 0
  canvas.height = 0
}

function exportCompressedWallpaper(canvas: HTMLCanvasElement): string | null {
  const attempts: ReadonlyArray<readonly [string, number]> = [
    ['image/webp', 0.86],
    ['image/webp', 0.78],
    ['image/jpeg', 0.85],
    ['image/jpeg', 0.78],
  ]
  for (const [mime, quality] of attempts) {
    try {
      const encoded = canvas.toDataURL(mime, quality)
      if (isWallpaperDataUrl(encoded)) return encoded
    } catch {
      return null
    }
  }
  return null
}

/**
 * Downscale a data URL onto a high-DPI (<= 2560px) WebP/JPEG canvas. Returns
 * null when Image/canvas cannot decode (jsdom) so the caller can keep the original.
 */
export function downscaleWallpaper(
  dataUrl: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string | null> {
  return new Promise((resolve) => {
    const signal = options?.signal
    if (signal?.aborted || typeof Image === 'undefined' || typeof document === 'undefined') {
      resolve(null)
      return
    }
    const image = new Image()
    const finish = createImageSettler(image, options?.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS, resolve, signal)
    const paint = (): void => {
      if (signal?.aborted) {
        finish(null)
        return
      }
      const width = image.naturalWidth || image.width
      const height = image.naturalHeight || image.height
      if (!width || !height) {
        finish(null)
        return
      }
      const scale = Math.min(1, MAX_WALLPAPER_EDGE / Math.max(width, height))
      const canvas = document.createElement('canvas')
      try {
        canvas.width = Math.max(1, Math.round(width * scale))
        canvas.height = Math.max(1, Math.round(height * scale))
        const context = canvas.getContext('2d')
        if (context === null) {
          finish(null)
          return
        }
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        finish(signal?.aborted ? null : exportCompressedWallpaper(canvas))
      } catch {
        finish(null)
      } finally {
        resetCanvasBuffer(canvas)
      }
    }
    image.onload = paint
    image.onerror = () => { finish(null) }
    image.src = dataUrl
    if (image.complete) paint()
  })
}

/** Encode a user-picked image into a persistable wallpaper data URL. */
export async function encodeWallpaperFile(
  file: File,
  options?: { signal?: AbortSignal },
): Promise<string | null> {
  const signal = options?.signal
  if (signal?.aborted || file.size > MAX_WALLPAPER_FILE_BYTES) return null
  const named = /\.(png|jpe?g|webp|gif)$/i.test(file.name)
  if (!ALLOWED_TYPES.has(file.type) && !named) return null
  let raw: string
  try {
    raw = await readFileAsDataUrl(file, signal)
  } catch {
    return null
  }
  if (signal?.aborted || !raw.startsWith('data:image/')) return null
  const resized = await downscaleWallpaper(raw, signal === undefined ? undefined : { signal })
  if (signal?.aborted) return null
  const next = resized ?? (isWallpaperDataUrl(raw) ? raw : null)
  if (next === null || next.length > MAX_WALLPAPER_DATA_URL_CHARS) return null
  return next
}

/** Pixel rectangle passed to CanvasRenderingContext2D.drawImage. */
export interface WallpaperCropRect {
  sx: number
  sy: number
  sw: number
  sh: number
}

/** Calculate a centered, zoomed cover crop for a source image. */
export function wallpaperCropRect(
  width: number,
  height: number,
  aspect: number,
  zoom: number,
  panX: number,
  panY: number,
): WallpaperCropRect {
  const safeWidth = Math.max(1, width)
  const safeHeight = Math.max(1, height)
  const safeAspect = Math.max(0.25, aspect || 1)
  const coverWidth = safeWidth / safeHeight >= safeAspect ? safeHeight * safeAspect : safeWidth
  const coverHeight = safeWidth / safeHeight >= safeAspect ? safeHeight : safeWidth / safeAspect
  const safeZoom = Math.max(1, zoom || 1)
  const sw = Math.max(1, Math.min(safeWidth, coverWidth / safeZoom))
  const sh = Math.max(1, Math.min(safeHeight, coverHeight / safeZoom))
  const maxX = Math.max(0, safeWidth - sw)
  const maxY = Math.max(0, safeHeight - sh)
  return {
    sx: Math.round(maxX * Math.min(1, Math.max(0, panX))),
    sy: Math.round(maxY * Math.min(1, Math.max(0, panY))),
    sw: Math.round(sw),
    sh: Math.round(sh),
  }
}

/** Crop a data URL in a bounded browser canvas; decode or canvas failures fail closed. */
export function cropWallpaper(
  dataUrl: string,
  rect: WallpaperCropRect,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string | null> {
  return new Promise((resolve) => {
    const signal = options?.signal
    if (signal?.aborted || !isWallpaperDataUrl(dataUrl) || typeof Image === 'undefined' || typeof document === 'undefined') {
      resolve(null)
      return
    }
    const image = new Image()
    const finish = createImageSettler(image, options?.timeoutMs ?? DEFAULT_CROP_TIMEOUT_MS, resolve, signal)
    const paintCrop = (): void => {
      if (signal?.aborted) {
        finish(null)
        return
      }
      const canvas = document.createElement('canvas')
      try {
        canvas.width = Math.max(1, rect.sw)
        canvas.height = Math.max(1, rect.sh)
        const context = canvas.getContext('2d')
        if (context === null) {
          finish(null)
          return
        }
        context.drawImage(image, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, canvas.width, canvas.height)
        finish(signal?.aborted ? null : exportCompressedWallpaper(canvas))
      } catch {
        finish(null)
      } finally {
        resetCanvasBuffer(canvas)
      }
    }
    image.onload = paintCrop
    image.onerror = () => { finish(null) }
    image.src = dataUrl
    if (image.complete) paintCrop()
  })
}

function wallpaperCanvasSolidityUncapped(kept: number): number {
  if (kept <= 40) return Math.round(kept * 0.375)
  if (kept <= 80) return Math.round(15 + (kept - 40) * 0.75)
  return Math.round(45 + (kept - 80) * 2.75)
}

/** Main-canvas solidity derived from the glass slider (legacy compatibility export). */
export function wallpaperCanvasSolidity(solidity: number): number {
  const kept = Math.min(100, Math.max(0, Math.round(solidity)))
  return Math.min(wallpaperCanvasSolidityUncapped(kept), MAX_WALLPAPER_CANVAS_SOLIDITY)
}

/**
 * Legacy compatibility surface mixer retained for exported API & existing unit specs.
 * Runtime optical surface projection now routes through `computeOpticalMaterial`
 * in `optical-material.ts`.
 */
export function mixWallpaperSurfaces(
  tokens: ThemeTokens,
  mode: 'light' | 'dark',
  solidity: number,
  terminalSolidity: number,
  acrylic = false,
): ThemeTokens {
  const next: ThemeTokens = { ...tokens }
  const kept = Math.min(100, Math.max(0, Math.round(solidity)))
  const canvasUncapped = wallpaperCanvasSolidityUncapped(kept)
  const canvas = acrylic
    ? Math.round(100 * (canvasUncapped / 100) ** 1.5)
    : Math.min(canvasUncapped, MAX_WALLPAPER_CANVAS_SOLIDITY)
  const sidebar = Math.round((canvasUncapped + kept) / 2)
  const raisedSolidity = acrylic ? DEFAULT_GLASS_OPACITY : kept
  const base = mode === 'dark'
    ? 'var(--dsw-static-neutral-bluish-950)'
    : 'var(--dsw-static-neutral-bluish-00)'
  const raised = mode === 'dark'
    ? 'var(--dsw-static-neutral-bluish-875)'
    : 'var(--dsw-static-neutral-bluish-00)'
  const surfaces: Record<string, { fallback: string; percent: number }> = {
    '--dsw-alias-bg-base': { fallback: base, percent: canvas },
    '--dsw-alias-bg-layer-1': { fallback: raised, percent: raisedSolidity },
    '--dsw-alias-bg-layer-2': { fallback: raised, percent: raisedSolidity },
    '--dsw-specific-sidebar-fill': { fallback: raised, percent: sidebar },
  }
  for (const [name, { fallback, percent }] of Object.entries(surfaces)) {
    const current = next[name]
    const solid = current !== undefined && !current.includes('color-mix') ? current : fallback
    next[name] = percent >= 100
      ? solid
      : `color-mix(in srgb, ${solid} ${percent}%, transparent)`
  }
  const pane = tokens['--dsw-alias-bg-base']
  const paneSolid = pane !== undefined && !pane.includes('color-mix') ? pane : base
  const paneKept = Math.min(100, Math.max(0, Math.round(terminalSolidity)))
  next['--dsw-alias-terminal-pane'] = paneKept >= 100
    ? paneSolid
    : `color-mix(in srgb, ${paneSolid} ${paneKept}%, transparent)`
  return next
}

// ---------------------------------------------------------------------------
// Document-singleton wallpaper & ambient fluid layer orchestration
// ---------------------------------------------------------------------------

let applied: { image: string; blurPx: number; factor: number; gradient: boolean } | null = null
let decodedFor = ''
let decoded: HTMLImageElement | null = null
let decodedBitmap: ImageBitmap | null = null
let decodeAbort: AbortController | null = null
let decodeTimer: ReturnType<typeof setTimeout> | null = null
let decodeGeneration = 0
let resizeBound = false
let wallpaperResizeTimer: ReturnType<typeof setTimeout> | null = null
let wallpaperSettleTimer: ReturnType<typeof setTimeout> | null = null
let dprMediaQuery: MediaQueryList | null = null
let dprListener: (() => void) | null = null
let gradientEngine: AmbientFluidRenderer | null = null

function clearDecodeTimer(): void {
  if (decodeTimer !== null) {
    clearTimeout(decodeTimer)
    decodeTimer = null
  }
}

function releaseDecodedResources(): void {
  decodeGeneration += 1
  clearDecodeTimer()
  if (decodeAbort !== null) {
    decodeAbort.abort()
    decodeAbort = null
  }
  if (decoded !== null) {
    releaseImageElement(decoded)
    decoded = null
  }
  if (decodedBitmap !== null) {
    try { decodedBitmap.close() } catch { /* ignore */ }
    decodedBitmap = null
  }
  decodedFor = ''
}

function destroyGradientEngine(): void {
  if (gradientEngine === null) return
  gradientEngine.destroy()
  gradientEngine = null
}

function clearWallpaperTimers(): void {
  if (wallpaperResizeTimer !== null) {
    clearTimeout(wallpaperResizeTimer)
    wallpaperResizeTimer = null
  }
  if (wallpaperSettleTimer !== null) {
    clearTimeout(wallpaperSettleTimer)
    wallpaperSettleTimer = null
  }
}

function unbindDprWatcher(): void {
  if (dprMediaQuery !== null && dprListener !== null) {
    dprMediaQuery.removeEventListener('change', dprListener)
  }
  dprMediaQuery = null
  dprListener = null
}

function bindDprWatcher(): void {
  unbindDprWatcher()
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  const dpr = window.devicePixelRatio || 1
  const mq = window.matchMedia(`(resolution: ${dpr}dppx)`)
  const onDprChange = (): void => {
    bindDprWatcher()
    scheduleWallpaperResize()
  }
  mq.addEventListener('change', onDprChange)
  dprMediaQuery = mq
  dprListener = onDprChange
}

function unbindWallpaperResize(): void {
  clearWallpaperTimers()
  unbindDprWatcher()
  if (resizeBound && typeof window !== 'undefined') {
    window.removeEventListener('resize', scheduleWallpaperResize)
    resizeBound = false
  }
}

/** Build the ambient fluid container hosting one DPR-decoupled analytic canvas. */
function createGradientLayer(): HTMLElement {
  const layer = document.createElement('div')
  layer.id = GRADIENT_LAYER_ID
  const canvas = document.createElement('canvas')
  canvas.id = GRADIENT_CANVAS_ID
  canvas.setAttribute('aria-hidden', 'true')
  layer.appendChild(canvas)
  return layer
}

/** Viewport plus bleed, in CSS px (matches the stylesheet's inset). */
function layerCssSize(): { width: number; height: number } {
  const width = typeof window === 'undefined' ? 0 : window.innerWidth
  const height = typeof window === 'undefined' ? 0 : window.innerHeight
  return {
    width: Math.max(1, width + WALLPAPER_BLEED * 2),
    height: Math.max(1, height + WALLPAPER_BLEED * 2),
  }
}

/**
 * Draw edge-clamped source pixels into a padded scratch canvas before blur
 * convolution so large blur radii never sample transparent black outside the
 * image bounds (eliminating dark corner/edge vignettes).
 */
function sourceDimensions(image: HTMLImageElement | ImageBitmap): { width: number; height: number } {
  if ('naturalWidth' in image) {
    return { width: image.naturalWidth || image.width, height: image.naturalHeight || image.height }
  }
  return { width: image.width, height: image.height }
}

function paintEdgeClampedSource(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  image: HTMLImageElement | ImageBitmap,
  dx: number,
  dy: number,
  drawWidth: number,
  drawHeight: number,
  targetW: number,
  targetH: number,
  pad: number,
): void {
  ctx.drawImage(image, dx + pad, dy + pad, drawWidth, drawHeight)
  if (pad <= 0) return
  const { width: iw, height: ih } = sourceDimensions(image)
  if (iw <= 0 || ih <= 0) return
  // Replicate 1-pixel edge strips outward into the bleed margin to approximate clamp-to-edge.
  const bottomMargin = Math.max(1, Math.ceil(targetH + pad - (dy + drawHeight)))
  const rightMargin = Math.max(1, Math.ceil(targetW + pad - (dx + drawWidth)))
  ctx.drawImage(image, 0, 0, iw, 1, dx + pad, 0, drawWidth, Math.max(1, Math.ceil(dy + pad)))
  ctx.drawImage(image, 0, ih - 1, iw, 1, dx + pad, dy + pad + drawHeight, drawWidth, bottomMargin)
  ctx.drawImage(image, 0, 0, 1, ih, 0, dy + pad, Math.max(1, Math.ceil(dx + pad)), drawHeight)
  ctx.drawImage(image, iw - 1, 0, 1, ih, dx + pad + drawWidth, dy + pad, rightMargin, drawHeight)
}

/**
 * Cover-crop and pre-bake static wallpapers at DPR-aware adaptive resolution.
 * Once baked (`data-baked="1"`), live CSS `filter: blur(...)` is suppressed so
 * scrolling and layout interactions pay zero per-frame convolution overhead.
 */
function drawWallpaperBitmap(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement | ImageBitmap,
  factor: number,
  blurPx: number,
  interactive = false,
): void {
  const context = canvas.getContext('2d')
  if (context === null) return
  const { width, height } = layerCssSize()
  const { width: sourceWidth, height: sourceHeight } = sourceDimensions(image)
  if (!sourceWidth || !sourceHeight) return

  const dpr = typeof window === 'undefined' ? 1 : (window.devicePixelRatio || 1)
  const { width: bitmapWidth, height: bitmapHeight } = computeWallpaperBitmapSize(
    width, height, dpr, sourceWidth, sourceHeight, factor, blurPx, interactive,
  )
  const scale = Math.max(bitmapWidth / sourceWidth, bitmapHeight / sourceHeight)
  const drawWidth = sourceWidth * scale
  const drawHeight = sourceHeight * scale
  const dx = (bitmapWidth - drawWidth) / 2
  const dy = (bitmapHeight - drawHeight) / 2

  canvas.width = bitmapWidth
  canvas.height = bitmapHeight

  const blurScale = Math.min(bitmapWidth / width, bitmapHeight / height)
  const scaledBlur = blurPx * blurScale
  const edgePad = blurPx > 0 ? Math.min(64, Math.ceil(scaledBlur * 2)) : 0

  let bakedOffscreen = false
  if (blurPx > 0 && typeof OffscreenCanvas === 'function') {
    let srcOffscreen: OffscreenCanvas | null = null
    let outOffscreen: OffscreenCanvas | null = null
    try {
      const paddedW = bitmapWidth + edgePad * 2
      const paddedH = bitmapHeight + edgePad * 2
      srcOffscreen = new OffscreenCanvas(paddedW, paddedH)
      const sctx = srcOffscreen.getContext('2d')
      outOffscreen = new OffscreenCanvas(bitmapWidth, bitmapHeight)
      const octx = outOffscreen.getContext('2d')
      if (sctx !== null && octx !== null) {
        paintEdgeClampedSource(sctx, image, dx, dy, drawWidth, drawHeight, bitmapWidth, bitmapHeight, edgePad)
        octx.filter = `blur(${scaledBlur.toFixed(2)}px)`
        octx.drawImage(srcOffscreen, -edgePad, -edgePad)
        octx.filter = 'none'
        if (typeof outOffscreen.transferToImageBitmap === 'function') {
          const bitmap = outOffscreen.transferToImageBitmap()
          context.drawImage(bitmap, 0, 0, bitmapWidth, bitmapHeight)
          bitmap.close()
        } else {
          context.drawImage(outOffscreen, 0, 0, bitmapWidth, bitmapHeight)
        }
        bakedOffscreen = true
      }
    } catch {
      bakedOffscreen = false
    } finally {
      if (srcOffscreen !== null) {
        srcOffscreen.width = 0
        srcOffscreen.height = 0
      }
      if (outOffscreen !== null) {
        outOffscreen.width = 0
        outOffscreen.height = 0
      }
    }
  }

  if (!bakedOffscreen) {
    const canFilter = blurPx > 0 && 'filter' in context
    if (canFilter) {
      context.filter = `blur(${scaledBlur.toFixed(2)}px)`
    }
    context.drawImage(image, dx, dy, drawWidth, drawHeight)
    if (canFilter) {
      context.filter = 'none'
    }
  }

  if (factor > 1) canvas.dataset.pixelated = '1'
  else delete canvas.dataset.pixelated
  canvas.dataset.baked = '1'
  canvas.style.backgroundImage = ''
}

function redrawApplied(interactive = false): void {
  if (applied === null || applied.gradient || typeof document === 'undefined') return
  const canvas = document.getElementById(WALLPAPER_INNER_ID)
  if (canvas === null) return
  redrawWallpaper(canvas as HTMLCanvasElement, applied.image, applied.factor, applied.blurPx, interactive)
}

function scheduleWallpaperResize(): void {
  if (wallpaperResizeTimer !== null) clearTimeout(wallpaperResizeTimer)
  wallpaperResizeTimer = setTimeout(() => {
    wallpaperResizeTimer = null
    redrawApplied(false)
  }, WALLPAPER_RESIZE_DEBOUNCE_MS)
}

function scheduleHighResSettleBake(): void {
  if (wallpaperSettleTimer !== null) clearTimeout(wallpaperSettleTimer)
  wallpaperSettleTimer = setTimeout(() => {
    wallpaperSettleTimer = null
    redrawApplied(false)
  }, WALLPAPER_SETTLE_BAKE_MS)
}

/** Draw now when the image/bitmap is decoded, otherwise decode once with timeout & cancellation guards. */
function redrawWallpaper(
  canvas: HTMLCanvasElement,
  image: string,
  factor: number,
  blurPx: number,
  interactive = false,
): void {
  if (decodedFor === image) {
    if (decodedBitmap !== null) {
      drawWallpaperBitmap(canvas, decodedBitmap, factor, blurPx, interactive)
      return
    }
    if (decoded !== null) {
      if (decoded.complete) drawWallpaperBitmap(canvas, decoded, factor, blurPx, interactive)
      return
    }
  }
  if (typeof Image === 'undefined') return
  releaseDecodedResources()
  const gen = decodeGeneration
  const controller = new AbortController()
  const next = new Image()
  decodedFor = image
  decoded = next
  decodeAbort = controller
  decodeTimer = setTimeout(() => {
    decodeTimer = null
    if (decodeGeneration !== gen) return
    releaseDecodedResources()
  }, WALLPAPER_DECODE_TIMEOUT_MS)

  const handleDecoded = (): void => {
    clearDecodeTimer()
    if (decodeGeneration !== gen || controller.signal.aborted || decoded !== next || applied === null || applied.image !== image) {
      return
    }
    if (typeof createImageBitmap === 'function') {
      void decodeWallpaperBitmap(next, { signal: controller.signal, timeoutMs: WALLPAPER_DECODE_TIMEOUT_MS }).then((bitmap) => {
        if (decodeGeneration !== gen || controller.signal.aborted || applied === null || applied.image !== image) {
          if (bitmap !== null) {
            try { bitmap.close() } catch { /* ignore */ }
          }
          return
        }
        if (bitmap === null) {
          if (decoded === next) redrawApplied(false)
          return
        }
        decodedBitmap = bitmap
        releaseImageElement(next)
        if (decoded === next) decoded = null
        redrawApplied(false)
      })
      return
    }
    redrawApplied(false)
  }

  next.onload = handleDecoded
  next.onerror = () => {
    if (decodeGeneration !== gen) return
    releaseDecodedResources()
  }
  next.src = image
  if (next.complete) {
    clearDecodeTimer()
    drawWallpaperBitmap(canvas, next, factor, blurPx, interactive)
  }
}

/** Write stored effect overrides onto `#dsh-gradient` and return normalized config. */
function applyGradientConfig(gradientEl: HTMLElement, extras: {
  backgroundEffectColors?: readonly string[] | undefined
  backgroundEffectSpeed?: number | undefined
  backgroundEffectCount?: number | undefined
  backgroundEffectVariant?: string | undefined
  colorScheme?: 'light' | 'dark' | undefined
  skin?: string | undefined
  themeGradientTokens?: Readonly<Record<string, string>> | undefined
}): GradientConfigState {
  const rawVariant = extras.backgroundEffectVariant ?? ''
  const variant: GradientVariant = (BACKGROUND_EFFECT_VARIANTS as readonly string[]).includes(rawVariant)
    ? (rawVariant as GradientVariant)
    : DEFAULT_BACKGROUND_EFFECT_VARIANT
  gradientEl.dataset.variant = variant
  const colors = sanitizeBackgroundEffectColors(extras.backgroundEffectColors)
  GRADIENT_COLOR_VARS.forEach((name, index) => {
    const value = colors[index] ?? ''
    if (value === '') gradientEl.style.removeProperty(name)
    else gradientEl.style.setProperty(name, value)
  })
  const speedPercent = clampBackgroundEffectSpeed(extras.backgroundEffectSpeed ?? DEFAULT_BACKGROUND_EFFECT_SPEED)
  if (speedPercent === NEUTRAL_BACKGROUND_EFFECT_SPEED) {
    gradientEl.style.removeProperty('--dsh-gradient-speed')
  } else {
    gradientEl.style.setProperty('--dsh-gradient-speed', `${speedPercent / 100}`)
  }
  const count = clampBackgroundEffectCount(extras.backgroundEffectCount ?? DEFAULT_BACKGROUND_EFFECT_COUNT)
  gradientEl.dataset.count = `${count}`
  return {
    variant,
    count,
    speed: speedPercent / 100,
    customColors: colors,
    ...(extras.colorScheme !== undefined ? { isDark: extras.colorScheme === 'dark' } : {}),
    ...(extras.skin !== undefined ? { skin: extras.skin } : {}),
    ...(extras.themeGradientTokens !== undefined ? { themeTokens: extras.themeGradientTokens } : {}),
  }
}

/**
 * Tear down the shared fixed backdrop layer, stop the ambient fluid engine,
 * release timers/DPR listeners, and remove `#dsh-wallpaper` from the document.
 */
export function disposeWallpaperLayer(): void {
  destroyGradientEngine()
  applied = null
  releaseDecodedResources()
  unbindWallpaperResize()
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.removeAttribute(WALLPAPER_ATTR)
  root.removeAttribute(GRADIENT_ATTR)
  const existingCanvas = document.getElementById(WALLPAPER_INNER_ID)
  if (existingCanvas instanceof HTMLCanvasElement) {
    resetCanvasBuffer(existingCanvas)
  }
  document.getElementById(WALLPAPER_LAYER_ID)?.remove()
  root.style.removeProperty('--dsh-wallpaper-blur')
}

/**
 * Paint or remove the shared fixed backdrop layer. Hosts either the DPR-aware
 * pre-baked wallpaper canvas or the next-gen ambient fluid canvas — the image
 * always wins. Idempotent per field.
 */
export function applyWallpaperLayer(extras: {
  wallpaperImage: string
  wallpaperBlur: number
  wallpaperPixelate: number
  backgroundEffect?: string | undefined
  backgroundEffectColors?: readonly string[] | undefined
  backgroundEffectSpeed?: number | undefined
  backgroundEffectCount?: number | undefined
  backgroundEffectVariant?: string | undefined
  colorScheme?: 'light' | 'dark' | undefined
  skin?: string | undefined
  themeGradientTokens?: Readonly<Record<string, string>> | undefined
}): void {
  if (typeof document === 'undefined') return
  const image = isWallpaperDataUrl(extras.wallpaperImage) ? extras.wallpaperImage : ''
  const gradient = image.length === 0 && extras.backgroundEffect === 'gradient'
  const root = document.documentElement
  if (!gradient) destroyGradientEngine()
  if (image.length === 0 && !gradient) {
    disposeWallpaperLayer()
    return
  }
  root.toggleAttribute(WALLPAPER_ATTR, image.length > 0)
  root.toggleAttribute(GRADIENT_ATTR, gradient)
  let layer = document.getElementById(WALLPAPER_LAYER_ID)
  if (layer === null) {
    layer = document.createElement('div')
    layer.id = WALLPAPER_LAYER_ID
    layer.setAttribute('aria-hidden', 'true')
    layer.setAttribute('data-window-decoration', '')
    document.body.insertBefore(layer, document.body.firstChild)
    applied = null
  }
  if (gradient) {
    const gradientEl = document.getElementById(GRADIENT_LAYER_ID) ?? createGradientLayer()
    if (gradientEl.parentElement === null) layer.appendChild(gradientEl)
    let canvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement | null
    if (canvas === null) {
      canvas = document.createElement('canvas')
      canvas.id = GRADIENT_CANVAS_ID
      canvas.setAttribute('aria-hidden', 'true')
      gradientEl.appendChild(canvas)
    }
    const existingCanvas = document.getElementById(WALLPAPER_INNER_ID)
    if (existingCanvas instanceof HTMLCanvasElement) {
      resetCanvasBuffer(existingCanvas)
    }
    releaseDecodedResources()
    existingCanvas?.remove()
    root.style.removeProperty('--dsh-wallpaper-blur')
    unbindWallpaperResize()
    const config = applyGradientConfig(gradientEl, extras)
    if (gradientEngine !== null && gradientEngine.canvas !== canvas) {
      destroyGradientEngine()
    }
    if (gradientEngine === null) {
      gradientEngine = createAmbientFluidRenderer(canvas, config, { canvasId: GRADIENT_CANVAS_ID })
    } else {
      gradientEngine.update(config)
    }
    applied = { image: '', blurPx: 0, factor: 1, gradient: true }
    return
  }
  document.getElementById(GRADIENT_LAYER_ID)?.remove()
  const blurPx = wallpaperBlurPx(extras.wallpaperBlur)
  const factor = wallpaperPixelFactor(extras.wallpaperPixelate)
  let canvas = document.getElementById(WALLPAPER_INNER_ID) as HTMLCanvasElement | null
  if (canvas === null) {
    canvas = document.createElement('canvas')
    canvas.id = WALLPAPER_INNER_ID
    layer.appendChild(canvas)
    applied = null
  }
  if (!resizeBound && typeof window !== 'undefined') {
    window.addEventListener('resize', scheduleWallpaperResize)
    bindDprWatcher()
    resizeBound = true
  }
  if (applied === null || applied.blurPx !== blurPx) {
    root.style.setProperty('--dsh-wallpaper-blur', `${blurPx}px`)
  }
  const imageChanged = applied === null || applied.image !== image
  const factorChanged = applied === null || applied.factor !== factor
  const blurChanged = applied === null || applied.blurPx !== blurPx
  const progressiveBlurDrag = !imageChanged && blurChanged && blurPx > 0 && adaptiveWallpaperEdgeCap(blurPx) > MAX_WALLPAPER_PREBAKE_EDGE
  if (imageChanged) {
    // Keep any already-baked canvas intact while the replacement image decodes
    // so wallpaper switches never flash an unbaked full-screen CSS blur pass.
    if (canvas.dataset.baked !== '1') {
      canvas.style.backgroundImage = `url("${image}")`
    }
  }
  if (factor > 1) canvas.dataset.pixelated = '1'
  else delete canvas.dataset.pixelated
  applied = { image, blurPx, factor, gradient: false }
  if (imageChanged || factorChanged || blurChanged) {
    if (progressiveBlurDrag) {
      redrawWallpaper(canvas, image, factor, blurPx, true)
      scheduleHighResSettleBake()
    } else {
      if (wallpaperSettleTimer !== null) {
        clearTimeout(wallpaperSettleTimer)
        wallpaperSettleTimer = null
      }
      redrawWallpaper(canvas, image, factor, blurPx, false)
    }
  }
}
