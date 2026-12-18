// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EFFECT_PRESETS, effectPalette } from '../src/client/effect-presets.ts'
import {
  GRADIENT_ATTR, GRADIENT_BASE_HEIGHT, GRADIENT_BASE_WIDTH, GRADIENT_BLOBS_ID,
  GRADIENT_BLUR_DECAY_MS, GRADIENT_BLUR_PAUSE_MS, GRADIENT_CANVAS_ID,
  GRADIENT_CLAUDE_STEP_MS, GRADIENT_LAYER_ID, GRADIENT_MAX_PIXELS,
  GRADIENT_STEP_MS, MAX_WALLPAPER_CANVAS_SOLIDITY, MAX_WALLPAPER_DATA_URL_CHARS,
  MAX_WALLPAPER_PREBAKE_EDGE, TERMINAL_PANE_MIN_SOLIDITY, TRANSPARENT_ATTR,
  TRANSPARENT_GLASS_SOLIDITY, WALLPAPER_ATTR, WALLPAPER_INNER_ID, WALLPAPER_LAYER_ID,
  WALLPAPER_RESIZE_DEBOUNCE_MS, WALLPAPER_SETTLE_BAKE_MS, WINDOW_HIDDEN_ATTR,
  adaptiveWallpaperEdgeCap, applyWallpaperLayer, clampWallpaperEffect,
  computeGradientBufferSize, cropWallpaper, decodeWallpaperBitmap,
  disposeWallpaperLayer, downscaleWallpaper, encodeWallpaperFile,
  isWallpaperDataUrl, mixWallpaperSurfaces, readFileAsDataUrl,
  wallpaperBlurPx, wallpaperCanvasSolidity, wallpaperPixelFactor,
} from '../src/wallpaper.ts'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
// These canvas fixtures exercise the browser DOM, not Electron's webview overload.
const htmlDocument: { createElement(tag: string, options?: ElementCreationOptions): HTMLElement } = document

afterEach(() => {
  // Route teardown through the layer so its module-level applied cache and engine reset.
  applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0 })
  document.documentElement.removeAttribute('data-dsh-backdrop')
  document.documentElement.removeAttribute('data-dsh-skin')
  document.documentElement.removeAttribute('data-dsh-minimal')
  document.documentElement.removeAttribute(WINDOW_HIDDEN_ATTR)
  document.body.removeAttribute('data-ds-dark-theme')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function createMockWebGL2Context() {
  const uniforms = new Map<string, unknown[]>()
  const loseContext = vi.fn()
  const drawArrays = vi.fn()
  const deleteProgram = vi.fn()
  const deleteBuffer = vi.fn()
  const ctx = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLES: 0x0004,
    createShader: vi.fn((type: number) => ({ type })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({ id: 'prog' })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    deleteProgram,
    createBuffer: vi.fn(() => ({ id: 'buf' })),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer,
    getAttribLocation: vi.fn(() => 0),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    getUniformLocation: vi.fn((_prog: unknown, name: string) => ({ name })),
    useProgram: vi.fn(),
    viewport: vi.fn(),
    uniform1f: vi.fn((loc: { name: string }, value: number) => { uniforms.set(loc.name, [value]) }),
    uniform2f: vi.fn((loc: { name: string }, a: number, b: number) => { uniforms.set(loc.name, [a, b]) }),
    uniform3f: vi.fn((loc: { name: string }, a: number, b: number, c: number) => { uniforms.set(loc.name, [a, b, c]) }),
    drawArrays,
    isContextLost: vi.fn(() => false),
    getExtension: vi.fn((name: string) => (name === 'WEBGL_lose_context' ? { loseContext } : null)),
  }
  return { ctx, uniforms, drawArrays, loseContext, deleteProgram, deleteBuffer }
}

function createMockCanvas2DContext() {
  const fillRect = vi.fn()
  const gradStops: Array<[number, string]> = []
  const grad = { addColorStop: vi.fn((stop: number, color: string) => { gradStops.push([stop, color]) }) }
  let filterAssigned = false
  const ctx = {
    globalCompositeOperation: 'source-over',
    fillStyle: '' as unknown,
    createLinearGradient: vi.fn(() => grad),
    createRadialGradient: vi.fn(() => grad),
    fillRect,
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    get filter() { return 'none' },
    set filter(_value: string) { filterAssigned = true },
  }
  return { ctx, fillRect, gradStops, wasFilterAssigned: () => filterAssigned }
}

describe('wallpaper helpers', () => {
  it('clamps effect percents and maps them to blur px and pixel scale', () => {
    expect(clampWallpaperEffect(Number.NaN)).toBe(0)
    expect(clampWallpaperEffect(-8)).toBe(0)
    expect(clampWallpaperEffect(140)).toBe(100)
    expect(clampWallpaperEffect(33.4)).toBe(33)
    expect(wallpaperBlurPx(0)).toBe(0)
    expect(wallpaperBlurPx(50)).toBe(20)
    expect(wallpaperPixelFactor(0)).toBe(1)
    expect(wallpaperPixelFactor(100)).toBe(20)
  })

  it('computes DPR-decoupled analytic gradient dimensions bounded by 8192 px', () => {
    expect(computeGradientBufferSize(1920, 1080)).toEqual({ width: GRADIENT_BASE_WIDTH, height: GRADIENT_BASE_HEIGHT })
    expect(computeGradientBufferSize(0, 0)).toEqual({ width: GRADIENT_BASE_WIDTH, height: GRADIENT_BASE_HEIGHT })
    expect(computeGradientBufferSize(Number.NaN, 900)).toEqual({ width: GRADIENT_BASE_WIDTH, height: GRADIENT_BASE_HEIGHT })
    for (const [w, h] of [[1440, 920], [3840, 1080], [400, 1200], [5120, 1440]] as const) {
      const size = computeGradientBufferSize(w, h)
      expect(size.width * size.height).toBeLessThanOrEqual(GRADIENT_MAX_PIXELS)
      expect(size.width).toBeGreaterThanOrEqual(16)
      expect(size.height).toBeGreaterThanOrEqual(16)
    }
  })

  it('accepts only bounded raster data URLs', () => {
    expect(isWallpaperDataUrl('')).toBe(false)
    expect(isWallpaperDataUrl('https://example.com/x.png')).toBe(false)
    expect(isWallpaperDataUrl(PNG)).toBe(true)
    expect(isWallpaperDataUrl(`${PNG}${'A'.repeat(MAX_WALLPAPER_DATA_URL_CHARS)}`)).toBe(false)
  })

  it('derives the layered canvas solidity from the glass slider', () => {
    expect(wallpaperCanvasSolidity(0)).toBe(0)
    expect(wallpaperCanvasSolidity(40)).toBe(15)
    expect(wallpaperCanvasSolidity(80)).toBe(MAX_WALLPAPER_CANVAS_SOLIDITY)
    expect(wallpaperCanvasSolidity(100)).toBe(MAX_WALLPAPER_CANVAS_SOLIDITY)
    expect(wallpaperCanvasSolidity(140)).toBe(MAX_WALLPAPER_CANVAS_SOLIDITY)
  })

  it('mixes layered chrome fills at the given solidity and keeps an existing hex', () => {
    const light = mixWallpaperSurfaces({}, 'light', 80, TERMINAL_PANE_MIN_SOLIDITY)
    expect(light['--dsw-alias-bg-base']).toContain('var(--dsw-static-neutral-bluish-00)')
    expect(light['--dsw-alias-bg-base']).toContain('45%')
    expect(light['--dsw-specific-sidebar-fill']).toContain('63%')
    expect(light['--dsw-alias-bg-layer-1']).toContain('80%')
    expect(light['--dsw-alias-terminal-pane']).toContain('75%')
    const low = mixWallpaperSurfaces({}, 'light', 40, TERMINAL_PANE_MIN_SOLIDITY)
    expect(low['--dsw-alias-bg-base']).toContain('15%')
    expect(low['--dsw-specific-sidebar-fill']).toContain('28%')
    const dark = mixWallpaperSurfaces({ '--dsw-alias-bg-base': '#120e18' }, 'dark', 70, 60)
    expect(dark['--dsw-alias-bg-base']).toContain('#120e18')
    expect(dark['--dsw-alias-bg-base']).toContain('color-mix')
    expect(dark['--dsw-alias-bg-layer-1']).toContain('70%')
    const already = mixWallpaperSurfaces({
      '--dsw-alias-bg-base': 'color-mix(in srgb, #fff 58%, transparent)',
    }, 'light', 120, 120)
    expect(already['--dsw-alias-bg-base']).toContain('var(--dsw-static-neutral-bluish-00)')
    expect(already['--dsw-alias-bg-base']).toContain(`${MAX_WALLPAPER_CANVAS_SOLIDITY}%`)
    const solid = mixWallpaperSurfaces({}, 'light', 100, 100)
    expect(solid['--dsw-alias-bg-base']).toContain(`${MAX_WALLPAPER_CANVAS_SOLIDITY}%`)
    expect(solid['--dsw-specific-sidebar-fill']).toBe('var(--dsw-static-neutral-bluish-00)')
    expect(solid['--dsw-alias-bg-layer-1']).toBe('var(--dsw-static-neutral-bluish-00)')
    expect(solid['--dsw-alias-terminal-pane']).toBe('var(--dsw-static-neutral-bluish-00)')
    expect(dark['--dsw-alias-terminal-pane']).toBe('color-mix(in srgb, #120e18 60%, transparent)')
  })

  it('dims the wallpaper bitmap with mask-1, eliminates blur(64px)/hard-light, and routes solely through data-dsh-backdrop', () => {
    const css = readFileSync(join(process.cwd(), 'packages/client/ui-theme/src/styles/wallpaper.css'), 'utf8')
    expect(css).toMatch(/#dsh-wallpaper::after[\s\S]{0,220}--dsw-alias-bg-mask-1/)
    expect(css).not.toMatch(/--dsw-terminal-pane-blur/)
    expect(css).not.toMatch(/blur\(64px\)/)
    expect(css).not.toMatch(/hard-light/)
    expect(css).not.toMatch(/#dsh-gradient-blobs/)
    expect(css).not.toMatch(/html\[data-dsh-wallpaper\]/)
    expect(css).not.toMatch(/html\[data-dsh-gradient\]/)
    expect(css).not.toMatch(/html\[data-dsh-window-material\]/)
    expect(css).toMatch(/html\[data-dsh-backdrop='wallpaper'\]/)
    expect(css).toMatch(/html\[data-dsh-backdrop='gradient'\]/)
    expect(css).toMatch(/html\[data-dsh-backdrop='acrylic'\]/)
    expect(css).toMatch(/#dsh-gradient-canvas[\s\S]{0,180}image-rendering:\s*auto/)
    expect(css).toMatch(/#dsh-wallpaper-inner:not\(\[data-baked='1'\]\)/)
  })

  it('mixes every chrome surface to 0% at the transparent-theme solidity', () => {
    const tokens = mixWallpaperSurfaces({}, 'light', TRANSPARENT_GLASS_SOLIDITY, TERMINAL_PANE_MIN_SOLIDITY)
    expect(tokens['--dsw-alias-bg-base']).toContain('0%')
    expect(tokens['--dsw-alias-bg-layer-1']).toContain('0%')
    expect(tokens['--dsw-alias-bg-layer-2']).toContain('0%')
    expect(tokens['--dsw-specific-sidebar-fill']).toContain('0%')
    expect(tokens['--dsw-alias-terminal-pane']).toContain(`${TERMINAL_PANE_MIN_SOLIDITY}%`)
  })

  it('drops the wallpaper dim mask under the transparent-theme attribute', () => {
    const css = readFileSync(join(process.cwd(), 'packages/client/ui-theme/src/styles/wallpaper.css'), 'utf8')
    expect(css).toMatch(/html\[data-dsh-transparent\] #dsh-wallpaper::after[\s\S]{0,120}background: transparent/)
    expect(TRANSPARENT_ATTR).toBe('data-dsh-transparent')
  })
})

describe('applyWallpaperLayer', () => {
  it('is a no-op when document is missing', () => {
    const original = globalThis.document
    vi.stubGlobal('document', undefined)
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 10, wallpaperPixelate: 10 })
    vi.stubGlobal('document', original)
    expect(original.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
  })

  it('creates, updates, and removes the fixed layer', () => {
    applyWallpaperLayer({ wallpaperImage: 'not-an-image', wallpaperBlur: 10, wallpaperPixelate: 10 })
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 25, wallpaperPixelate: 50 })
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(true)
    const inner = document.getElementById(WALLPAPER_INNER_ID)
    expect(inner?.tagName).toBe('CANVAS')
    expect((inner as HTMLCanvasElement).style.backgroundImage).toContain('data:image/png')
    expect(document.documentElement.style.getPropertyValue('--dsh-wallpaper-blur')).toBe('10px')
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 0, wallpaperPixelate: 0 })
    expect(document.getElementById(WALLPAPER_LAYER_ID)).not.toBeNull()
    expect(document.documentElement.style.getPropertyValue('--dsh-wallpaper-blur')).toBe('0px')
    applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0 })
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(false)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
    expect(document.documentElement.style.getPropertyValue('--dsh-wallpaper-blur')).toBe('')
  })

  it('pre-bakes blurred static wallpapers via OffscreenCanvas <=960px and debounces resize by 200ms', () => {
    vi.useFakeTimers()
    class InstantImage {
      complete = true
      width = 1920
      height = 1080
      naturalWidth = 1920
      naturalHeight = 1080
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { /* decode already finished */ }
    }
    vi.stubGlobal('Image', InstantImage)

    const offscreenCalls: Array<{ width: number; height: number; filter: string }> = []
    class FakeOffscreenCanvas {
      width: number
      height: number
      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }
      getContext() {
        const record = { width: this.width, height: this.height, filter: '' }
        return {
          _filter: 'none',
          set filter(value: string) {
            this._filter = value
            if (value !== 'none') record.filter = value
          },
          get filter() { return this._filter },
          drawImage: () => { offscreenCalls.push({ ...record }) },
        }
      }
      transferToImageBitmap() {
        return { close: vi.fn() }
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)

    const drawn: unknown[][] = []
    const context = { drawImage: (...args: unknown[]) => { drawn.push(args) } }
    const createElement = Reflect.get(document, 'createElement').bind(document)
    const canvas = createElement('canvas')
    Object.defineProperty(canvas, 'getContext', { value: () => context })
    vi.spyOn(htmlDocument, 'createElement').mockImplementation((tag: string) =>
      tag === 'canvas' ? canvas : createElement(tag))

    // 100% pixelation, 0 blur -> bitmap = (viewport + bleed) / 20, data-pixelated="1".
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 0, wallpaperPixelate: 100 })
    expect(drawn).toHaveLength(1)
    expect(canvas.width).toBe(Math.max(1, Math.round((window.innerWidth + 96) / 20)))
    expect(canvas.height).toBe(Math.max(1, Math.round((window.innerHeight + 96) / 20)))
    expect(canvas.dataset.pixelated).toBe('1')
    expect(canvas.dataset.baked).toBe('1')
    expect(canvas.style.backgroundImage).toBe('')

    // Same state re-applied: no redraw.
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 0, wallpaperPixelate: 100 })
    expect(drawn).toHaveLength(1)

    // Blurred wallpaper (50% = 20px, pixelate 0): edge-clamped source (5 draws) + blurred pre-bake (1 draw) <= 960px.
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 50, wallpaperPixelate: 0 })
    expect(drawn).toHaveLength(2)
    const blurredCallsAfterFirst = offscreenCalls.filter(call => call.filter !== '')
    expect(blurredCallsAfterFirst).toHaveLength(1)
    expect(offscreenCalls.filter(call => call.filter === '')).toHaveLength(5)
    expect(Math.max(canvas.width, canvas.height)).toBeLessThanOrEqual(MAX_WALLPAPER_PREBAKE_EDGE)
    expect(blurredCallsAfterFirst[0]?.filter).toMatch(/^blur\(\d+(?:\.\d+)?px\)$/)
    expect(canvas.dataset.pixelated).toBeUndefined()
    expect(canvas.dataset.baked).toBe('1')

    // Combined 100% blur (40px) + 100% pixelate (factor 20): blur radius scales by
    // bitmapWidth / cssWidth so stretching back to CSS size stays at 40 CSS px (~2px in bitmap),
    // instead of blowing up to ~800 CSS px.
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 100, wallpaperPixelate: 100 })
    expect(drawn).toHaveLength(3)
    const blurredCallsAfterSecond = offscreenCalls.filter(call => call.filter !== '')
    expect(blurredCallsAfterSecond).toHaveLength(2)
    const cssW = Math.max(1, window.innerWidth + 96)
    const cssH = Math.max(1, window.innerHeight + 96)
    const expectedScale = Math.min(canvas.width / cssW, canvas.height / cssH)
    const expectedBlur = (40 * expectedScale).toFixed(2)
    expect(blurredCallsAfterSecond[1]?.filter).toBe(`blur(${expectedBlur}px)`)

    // Light blur (15% = 6px, pixelate 0) triggers interactive <=960px pre-bake first,
    // then upgrades to Nyquist HiDPI after WALLPAPER_SETTLE_BAKE_MS.
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 15, wallpaperPixelate: 0 })
    expect(drawn).toHaveLength(4)
    expect(Math.max(canvas.width, canvas.height)).toBeLessThanOrEqual(MAX_WALLPAPER_PREBAKE_EDGE)
    vi.advanceTimersByTime(WALLPAPER_SETTLE_BAKE_MS)
    expect(drawn).toHaveLength(5)
    expect(adaptiveWallpaperEdgeCap(wallpaperBlurPx(15))).toBeGreaterThan(MAX_WALLPAPER_PREBAKE_EDGE)

    // Viewport resize is debounced by 200ms.
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('resize'))
    expect(drawn).toHaveLength(5)
    vi.advanceTimersByTime(WALLPAPER_RESIZE_DEBOUNCE_MS)
    expect(drawn).toHaveLength(6)
  })

  it('paints the analytic gradient canvas only while no wallpaper image is set', () => {
    const gradient = { wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0, backgroundEffect: 'gradient' as const }
    applyWallpaperLayer(gradient)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(false)
    expect(document.getElementById(GRADIENT_LAYER_ID)).not.toBeNull()
    expect(document.getElementById(GRADIENT_CANVAS_ID)?.tagName).toBe('CANVAS')
    expect(document.getElementById(GRADIENT_BLOBS_ID)).toBeNull()
    expect(document.getElementById(WALLPAPER_INNER_ID)).toBeNull()

    // The image always wins: the gradient steps aside while a wallpaper is live.
    applyWallpaperLayer({ ...gradient, wallpaperImage: PNG })
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(true)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    expect(document.getElementById(GRADIENT_LAYER_ID)).toBeNull()
    expect(document.getElementById(WALLPAPER_INNER_ID)).not.toBeNull()

    // Clearing the image brings the stored effect back.
    applyWallpaperLayer(gradient)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)
    expect(document.getElementById(WALLPAPER_INNER_ID)).toBeNull()
    expect(document.getElementById(GRADIENT_CANVAS_ID)).not.toBeNull()

    // Off tears the whole layer down.
    applyWallpaperLayer({ ...gradient, backgroundEffect: 'none' })
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
  })

  it('renders on a DPR-decoupled 288x162 WebGL2 canvas at 30 FPS, smoothly decays to 0-rAF on blur, and releases GPU memory off gradient', () => {
    vi.useFakeTimers()
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.stubGlobal('devicePixelRatio', 3)
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)

    const frames = new Map<number, FrameRequestCallback>()
    let nextRaf = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRaf++
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })

    const reducedMedia = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', () => reducedMedia)

    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })

    const webglInstances: ReturnType<typeof createMockWebGL2Context>[] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string) => {
      if (type !== 'webgl2') return null
      const instance = createMockWebGL2Context()
      webglInstances.push(instance)
      return instance.ctx as unknown as WebGL2RenderingContext
    })

    const flushRaf = (time: number) => {
      now = time
      const batch = [...frames.values()]
      frames.clear()
      for (const cb of batch) cb(time)
    }

    try {
      expect(GRADIENT_STEP_MS).toBeCloseTo(1000 / 24, 5)
      expect(GRADIENT_CLAUDE_STEP_MS).toBeCloseTo(1000 / 15, 5)
      expect(GRADIENT_BLUR_PAUSE_MS).toBe(GRADIENT_BLUR_DECAY_MS)
      expect(GRADIENT_BLUR_DECAY_MS).toBe(1200)
      document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
      const gradient = {
        wallpaperImage: '',
        wallpaperBlur: 0,
        wallpaperPixelate: 0,
        backgroundEffect: 'gradient' as const,
        backgroundEffectVariant: 'aurora' as const,
        backgroundEffectColors: ['#102030', '#203040', '#a1b2c3'],
        backgroundEffectSpeed: 150,
        backgroundEffectCount: 3,
      }
      applyWallpaperLayer(gradient)

      const firstWebgl = webglInstances[0]
      expect(firstWebgl).toBeDefined()
      const canvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
      expect(canvas.width).toBe(GRADIENT_BASE_WIDTH)
      expect(canvas.height).toBe(GRADIENT_BASE_HEIGHT)
      expect(canvas.width * canvas.height).toBeLessThanOrEqual(GRADIENT_MAX_PIXELS)
      expect(firstWebgl?.drawArrays).toHaveBeenCalledTimes(1)
      expect(firstWebgl?.uniforms.get('u_variant')).toEqual([1])
      expect(firstWebgl?.uniforms.get('u_count')).toEqual([3])

      // Timer-gated 30 FPS pacing: zero wasted rAF wakeups during the ~33ms wait.
      expect(frames.size).toBe(0)
      now = 1010
      vi.advanceTimersByTime(10)
      expect(frames.size).toBe(0)
      expect(firstWebgl?.drawArrays).toHaveBeenCalledTimes(1)

      // Past 30 FPS cadence: timer arms a single VSync rAF and submits next draw.
      const nextStep = Math.ceil(GRADIENT_STEP_MS) + 2
      now = 1000 + nextStep
      vi.advanceTimersByTime(nextStep)
      expect(frames.size).toBe(1)
      flushRaf(now)
      expect(firstWebgl?.drawArrays).toHaveBeenCalledTimes(2)

      // 1) Hidden document -> immediate 0 rAF and 0 timers.
      visibility = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)

      // 2) Window blur -> smooth exponential coast over GRADIENT_BLUR_DECAY_MS then 0 rAF and 0 timers; focus ramps back.
      window.dispatchEvent(new Event('blur'))
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)
      now += GRADIENT_BLUR_DECAY_MS + 50
      vi.advanceTimersByTime(GRADIENT_BLUR_DECAY_MS + 50)
      flushRaf(now)
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      now += 120
      window.dispatchEvent(new Event('focus'))
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)
      flushRaf(now)

      // 3) Minimized / tray window attribute -> 0 rAF.
      document.documentElement.setAttribute(WINDOW_HIDDEN_ATTR, '')
      now += 120
      vi.advanceTimersByTime(120)
      flushRaf(now)
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      document.documentElement.removeAttribute(WINDOW_HIDDEN_ATTR)
      applyWallpaperLayer(gradient)
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)

      // 4) Leaving gradient ('solid') -> immediately disposes WebGL & zeroes canvas; returning recreates fresh WebGL on a clean canvas.
      document.documentElement.setAttribute('data-dsh-backdrop', 'solid')
      applyWallpaperLayer(gradient)
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(firstWebgl?.deleteBuffer).toHaveBeenCalledOnce()
      expect(firstWebgl?.deleteProgram).toHaveBeenCalledOnce()
      expect(firstWebgl?.loseContext).toHaveBeenCalledOnce()
      expect(canvas.width).toBe(0)
      expect(canvas.height).toBe(0)

      document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
      applyWallpaperLayer(gradient)
      const recreatedCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
      expect(recreatedCanvas).not.toBe(canvas)
      expect(recreatedCanvas.width).toBe(GRADIENT_BASE_WIDTH)
      expect(recreatedCanvas.height).toBe(GRADIENT_BASE_HEIGHT)
      expect(webglInstances).toHaveLength(2)
      expect(webglInstances[1]?.drawArrays).toHaveBeenCalledTimes(1)

      // 5) Codex skin -> immediately releases WebGL & zeroes canvas; Claude skin -> gentle 15 FPS warm micro-drift.
      document.documentElement.setAttribute('data-dsh-skin', 'codex')
      applyWallpaperLayer(gradient)
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(webglInstances[1]?.loseContext).toHaveBeenCalledOnce()
      expect(recreatedCanvas.width).toBe(0)
      expect(recreatedCanvas.height).toBe(0)

      document.documentElement.setAttribute('data-dsh-skin', 'claude')
      applyWallpaperLayer(gradient)
      expect(webglInstances).toHaveLength(3)
      expect(webglInstances[2]?.uniforms.get('u_intensity')).toEqual([0.72])
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)

      document.documentElement.removeAttribute('data-dsh-skin')
      applyWallpaperLayer(gradient)
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)

      // 6) Minimal mode -> 0 rAF and releases GPU context.
      document.documentElement.setAttribute('data-dsh-minimal', '')
      applyWallpaperLayer(gradient)
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(webglInstances[2]?.loseContext).toHaveBeenCalledOnce()
      document.documentElement.removeAttribute('data-dsh-minimal')
      applyWallpaperLayer(gradient)
      expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)

      // 7) prefers-reduced-motion -> 0 rAF and 0 timers.
      reducedMedia.matches = true
      reducedMedia.dispatchEvent(new Event('change'))
      expect(frames.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)

      // Teardown releases active WebGL objects and zeroes canvas.
      const lastWebgl = webglInstances[webglInstances.length - 1]
      const activeCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
      applyWallpaperLayer({ ...gradient, backgroundEffect: 'none' })
      expect(lastWebgl?.deleteBuffer).toHaveBeenCalledOnce()
      expect(lastWebgl?.deleteProgram).toHaveBeenCalledOnce()
      expect(lastWebgl?.loseContext).toHaveBeenCalledOnce()
      expect(activeCanvas.width).toBe(0)
      expect(activeCanvas.height).toBe(0)
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState
    }
  })

  it('starts with 0 rAF and 0 timers when mounted while the document is unfocused', () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const raf = vi.fn(() => 1)
    vi.stubGlobal('requestAnimationFrame', raf)
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const webgl = createMockWebGL2Context()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string) =>
      type === 'webgl2' ? (webgl.ctx as unknown as WebGL2RenderingContext) : null)

    document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
    applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0, backgroundEffect: 'gradient' })
    expect(webgl.drawArrays).toHaveBeenCalledTimes(1)
    expect(raf).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    window.dispatchEvent(new Event('focus'))
    expect(raf.mock.calls.length + vi.getTimerCount()).toBeGreaterThan(0)
  })

  it('preserves drawing buffer and repaints gradient canvas when skin or dark palette changes while stationary', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const frames = new Map<number, FrameRequestCallback>()
    let nextRaf = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRaf++
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })

    let capturedAttrs: WebGLContextAttributes | undefined
    const webgl = createMockWebGL2Context()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string, attrs?: unknown) => {
      if (type !== 'webgl2') return null
      capturedAttrs = attrs as WebGLContextAttributes | undefined
      return webgl.ctx as unknown as WebGL2RenderingContext
    })

    document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
    document.documentElement.setAttribute(WINDOW_HIDDEN_ATTR, '')
    document.body.setAttribute('data-ds-dark-theme', '')
    applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0, backgroundEffect: 'gradient' })
    expect(capturedAttrs?.preserveDrawingBuffer).toBe(true)
    expect(webgl.drawArrays).toHaveBeenCalledTimes(1)
    const initialBloom0 = webgl.uniforms.get('u_bloom0')

    // Switching root skin to Claude while stationary repaints synchronously and schedules one rAF commit.
    document.documentElement.setAttribute('data-dsh-skin', 'claude')
    await Promise.resolve()
    expect(webgl.drawArrays).toHaveBeenCalledTimes(2)
    expect(webgl.uniforms.get('u_bloom0')).not.toEqual(initialBloom0)
    expect(frames.size).toBe(1)

    const [rafId, commit] = [...frames.entries()][0]!
    frames.delete(rafId)
    commit(16)
    expect(webgl.drawArrays).toHaveBeenCalledTimes(3)
    expect(frames.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    // Body theme mutation while stationary updates the preserved buffer immediately even before rAF fires.
    document.body.removeAttribute('data-ds-dark-theme')
    await Promise.resolve()
    expect(webgl.drawArrays).toHaveBeenCalledTimes(4)
    expect(webgl.uniforms.get('u_isDark')).toEqual([0])
    expect(frames.size).toBe(1)
  })

  it('rebuilds a fresh WebGL2 canvas cleanly when intentional loseContext dispatches real webglcontextlost events before returning to gradient', async () => {
    vi.useFakeTimers()
    let now = 2000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)

    const frames = new Map<number, FrameRequestCallback>()
    let nextRaf = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRaf++
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })

    const webglInstances: Array<ReturnType<typeof createMockWebGL2Context> & { owner: HTMLCanvasElement; lostEvents: number }> = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, type: string) {
      if (type !== 'webgl2') return null
      const instance = Object.assign(createMockWebGL2Context(), { owner: this, lostEvents: 0 })
      // Mirror Khronos WEBGL_lose_context: loseContext() dispatches webglcontextlost
      // on the owning canvas (both synchronously and queued asynchronously).
      instance.loseContext.mockImplementation(() => {
        instance.lostEvents += 1
        this.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
        setTimeout(() => {
          this.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
        }, 0)
      })
      webglInstances.push(instance)
      return instance.ctx as unknown as WebGL2RenderingContext
    })

    const gradient = {
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'gradient' as const,
    }
    document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
    applyWallpaperLayer(gradient)
    const firstCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
    expect(webglInstances).toHaveLength(1)
    expect(webglInstances[0]?.drawArrays).toHaveBeenCalledTimes(1)

    // Leave gradient via Codex skin mutation while keeping gradient config intact:
    // MutationObserver -> syncLoop -> releaseBackend -> loseContext() dispatches
    // real sync + async webglcontextlost events on the old canvas before return.
    document.documentElement.setAttribute('data-dsh-skin', 'codex')
    await Promise.resolve()
    vi.advanceTimersByTime(10)
    expect(webglInstances[0]?.lostEvents).toBe(1)
    expect(firstCanvas.width).toBe(0)
    expect(firstCanvas.height).toBe(0)
    expect(frames.size).toBe(0)

    // Return to default skin via DOM mutation alone: must not be stuck in
    // contextLost=true; must swap in a fresh canvas, render, and resume animation.
    now += 150
    document.documentElement.removeAttribute('data-dsh-skin')
    await Promise.resolve()
    const rebuiltCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
    expect(rebuiltCanvas).not.toBe(firstCanvas)
    expect(rebuiltCanvas.width).toBe(GRADIENT_BASE_WIDTH)
    expect(rebuiltCanvas.height).toBe(GRADIENT_BASE_HEIGHT)
    expect(webglInstances).toHaveLength(2)
    expect(webglInstances[1]?.drawArrays).toHaveBeenCalledTimes(1)
    expect(frames.size + vi.getTimerCount()).toBeGreaterThan(0)
  })

  it('replaces a WebGL-tainted canvas before falling back to Canvas2D on shader failure and failed context restore', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})

    // 1) Initial WebGL context acquired (locks canvas mode) then shader compile fails -> must swap <canvas>.
    const lockedToWebGL = new WeakSet<HTMLCanvasElement>()
    const failedWebgl = createMockWebGL2Context()
    failedWebgl.ctx.getShaderParameter = vi.fn(() => false)
    const c2d = createMockCanvas2DContext()
    let webglMode: 'fail-compile' | 'succeed' | 'fail-restore' = 'fail-compile'
    const okWebgl = createMockWebGL2Context()

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, type: string) {
      if (type === 'webgl2') {
        if (webglMode === 'fail-compile') {
          lockedToWebGL.add(this)
          return failedWebgl.ctx as unknown as WebGL2RenderingContext
        }
        if (webglMode === 'succeed') {
          lockedToWebGL.add(this)
          return okWebgl.ctx as unknown as WebGL2RenderingContext
        }
        return null
      }
      if (type === '2d') {
        // Spec behavior: a canvas locked to WebGL can never yield a 2d context.
        if (lockedToWebGL.has(this)) return null
        return c2d.ctx as unknown as CanvasRenderingContext2D
      }
      return null
    })

    document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
    applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0, backgroundEffect: 'gradient' })
    expect(failedWebgl.loseContext).toHaveBeenCalledOnce()
    expect(c2d.fillRect).toHaveBeenCalled()
    expect(c2d.ctx.fillStyle).not.toBe('rgba(0, 0, 0, 0.24)')
    const freshAfterCompileFail = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
    expect(lockedToWebGL.has(freshAfterCompileFail)).toBe(false)

    // 2) Context loss followed by failed WebGL restore -> swaps <canvas> and falls back cleanly to Canvas2D.
    applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0, backgroundEffect: 'none' })
    c2d.fillRect.mockClear()
    webglMode = 'succeed'
    applyWallpaperLayer({ wallpaperImage: '', wallpaperBlur: 0, wallpaperPixelate: 0, backgroundEffect: 'gradient' })
    const webglCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
    expect(lockedToWebGL.has(webglCanvas)).toBe(true)

    webglMode = 'fail-restore'
    webglCanvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
    webglCanvas.dispatchEvent(new Event('webglcontextrestored'))
    const freshAfterRestoreFail = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement
    expect(freshAfterRestoreFail).not.toBe(webglCanvas)
    expect(lockedToWebGL.has(freshAfterRestoreFail)).toBe(false)
    expect(c2d.fillRect).toHaveBeenCalled()
  })

  it('falls back to analytic Canvas2D rendering with calibrated source-over alpha and zero ctx.filter when WebGL is unavailable', () => {
    const c2d = createMockCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string) =>
      type === '2d' ? (c2d.ctx as unknown as CanvasRenderingContext2D) : null)
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})

    document.body.setAttribute('data-ds-dark-theme', '')
    for (const variant of ['orbs', 'aurora', 'chaos', 'rays'] as const) {
      applyWallpaperLayer({
        wallpaperImage: '',
        wallpaperBlur: 0,
        wallpaperPixelate: 0,
        backgroundEffect: 'gradient',
        backgroundEffectVariant: variant,
        backgroundEffectCount: 4,
      })
    }
    expect(c2d.fillRect).toHaveBeenCalled()
    expect(c2d.wasFilterAssigned()).toBe(false)
    expect(c2d.ctx.globalCompositeOperation).toBe('source-over')
    // v0.3.17 hard-light bloom alpha (0.760 on orbs) + calibrated mask veil keeps dark Canvas2D crisp.
    expect(c2d.gradStops.some(([, color]) => color.includes('0.760'))).toBe(true)
    expect(c2d.ctx.fillStyle).toBe('rgba(0, 0, 0, 0.5)')
  })

  it('adapts named light presets without rewriting saved colors, other families or custom overrides', () => {
    for (const preset of EFFECT_PRESETS) {
      const { id, colors } = preset
      const light = effectPalette(id, colors, 'light', 'deepseek')
      if (id === 'default') {
        expect(light.colors).toEqual([])
        continue
      }
      expect(light.colors).toHaveLength(7)
      expect(light.veil).toContain('radial-gradient')
      expect(effectPalette(id, colors, 'dark', 'deepseek')).toEqual({ colors })
      expect(effectPalette(id, colors, 'light', 'celadon')).toEqual({ colors })
      expect(effectPalette('custom', colors, 'light', 'deepseek')).toEqual({ colors })
      const edited = [...colors]
      edited[4] = '#112233'
      expect(effectPalette(id, edited, 'light', 'deepseek')).toEqual({ colors: edited })
    }
  })

  it('writes stored color, speed, count, and variant overrides onto the gradient element', () => {
    applyWallpaperLayer({
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'gradient',
      backgroundEffectColors: ['#102030', '', '#a1b2c3', 'junk'],
      backgroundEffectSpeed: 160,
      backgroundEffectCount: 3,
      backgroundEffectVariant: 'chaos',
    })
    const layer = document.getElementById(GRADIENT_LAYER_ID) as HTMLElement
    expect(layer.dataset.variant).toBe('chaos')
    expect(layer.dataset.count).toBe('3')
    expect(layer.style.getPropertyValue('--dsh-gradient-start')).toBe('#102030')
    expect(layer.style.getPropertyValue('--dsh-gradient-end')).toBe('')
    expect(layer.style.getPropertyValue('--dsh-gradient-1')).toBe('#a1b2c3')
    expect(layer.style.getPropertyValue('--dsh-gradient-2')).toBe('')
    expect(layer.style.getPropertyValue('--dsh-gradient-speed')).toBe('1.6')

    // Reset clears the inline overrides.
    applyWallpaperLayer({
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'gradient',
      backgroundEffectColors: [],
      backgroundEffectSpeed: 100,
      backgroundEffectCount: 5,
      backgroundEffectVariant: 'bogus',
    })
    expect(layer.dataset.variant).toBe('orbs')
    expect(layer.dataset.count).toBe('5')
    expect(layer.style.getPropertyValue('--dsh-gradient-start')).toBe('')
    expect(layer.style.getPropertyValue('--dsh-gradient-speed')).toBe('')
  })

  it('consumes Claude gradient tokens without skipping them, synchronizes themeGradientTokens before DOM body.style updates, and avoids cool-blue light washout', () => {
    const webgl = createMockWebGL2Context()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string) =>
      type === 'webgl2' ? (webgl.ctx as unknown as WebGL2RenderingContext) : null)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})

    // 1) Claude skin reads its own --dsw-specific-gradient-* CSS custom properties on document.body.
    document.documentElement.setAttribute('data-dsh-backdrop', 'gradient')
    document.documentElement.setAttribute('data-dsh-skin', 'claude')
    document.body.style.setProperty('--dsw-specific-gradient-start', '#f5efe6')
    document.body.style.setProperty('--dsw-specific-gradient-end', '#eadbc8')
    document.body.style.setProperty('--dsw-specific-gradient-1', '#d97757')
    document.body.style.setProperty('--dsw-specific-gradient-2', '#e8a27c')
    document.body.style.setProperty('--dsw-specific-gradient-3', '#c6613f')
    document.body.style.setProperty('--dsw-specific-gradient-4', '#f2d0b6')
    document.body.style.setProperty('--dsw-specific-gradient-5', '#b85332')
    applyWallpaperLayer({
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'gradient',
      backgroundEffectColors: [],
    })
    const claudeBloom0 = webgl.uniforms.get('u_bloom0') as [number, number, number]
    // #d97757 -> (217/255, 119/255, 87/255) = warm terracotta (R >> B).
    expect(claudeBloom0[0]).toBeCloseTo(217 / 255, 2)
    expect(claudeBloom0[1]).toBeCloseTo(119 / 255, 2)
    expect(claudeBloom0[2]).toBeCloseTo(87 / 255, 2)

    // 2) Synchronous themeGradientTokens and skin override stale DOM attributes/body.style immediately (no waiting for ThemePresenter).
    expect(webgl.uniforms.get('u_intensity')).toBeCloseTo(0.72, 2)
    document.documentElement.setAttribute('data-dsh-skin', 'codex')
    applyWallpaperLayer({
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'gradient',
      backgroundEffectColors: [],
      colorScheme: 'light',
      skin: 'default',
      themeGradientTokens: {
        '--dsw-specific-gradient-start': '#e8f3ee',
        '--dsw-specific-gradient-end': '#d7eae2',
        '--dsw-specific-gradient-1': '#2b9e78',
        '--dsw-specific-gradient-2': '#4ab593',
        '--dsw-specific-gradient-3': '#1f7f60',
        '--dsw-specific-gradient-4': '#7acbb1',
        '--dsw-specific-gradient-5': '#3aa984',
      },
    })
    const celadonBloom0 = webgl.uniforms.get('u_bloom0') as [number, number, number]
    // #2b9e78 -> (43/255, 158/255, 120/255) = jade green, applied synchronously despite stale codex skin and terracotta body.style.
    expect(celadonBloom0[0]).toBeCloseTo(43 / 255, 2)
    expect(celadonBloom0[1]).toBeCloseTo(158 / 255, 2)
    expect(celadonBloom0[2]).toBeCloseTo(120 / 255, 2)
    expect(webgl.uniforms.get('u_intensity')).toBeCloseTo(1, 2)
    document.documentElement.removeAttribute('data-dsh-skin')

    // 3) Explicit custom colors still take precedence over themeGradientTokens.
    applyWallpaperLayer({
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'gradient',
      backgroundEffectColors: ['', '', '#9333ea'],
      colorScheme: 'light',
      themeGradientTokens: {
        '--dsw-specific-gradient-1': '#2b9e78',
      },
    })
    const customBloom0 = webgl.uniforms.get('u_bloom0') as [number, number, number]
    expect(customBloom0[0]).toBeCloseTo(0x93 / 255, 2)
    expect(customBloom0[1]).toBeCloseTo(0x33 / 255, 2)
    expect(customBloom0[2]).toBeCloseTo(0xea / 255, 2)

    // 4) Fragment shader uses v0.3.17 hard-light bloom compositing without hardcoded cool-blue washout.
    const shaderSources = webgl.ctx.shaderSource.mock.calls.map(call => String(call[1]))
    const fragmentSource = shaderSources.find(src => src.includes('u_bloom0')) ?? ''
    expect(fragmentSource).not.toContain('vec3(0.96, 0.97, 0.99)')
    expect(fragmentSource).not.toContain('mistBase = baseLin * 0.72')
    expect(fragmentSource).toContain('hardLight(')
    expect(fragmentSource).toMatch(/if \(u_isDark > 0\.5\) \{\s*col \*= 0\.50;/)
    expect(fragmentSource).not.toContain('mix(0.76, 0.50')

    // Cleanup inline body styles set by this test.
    for (const token of [
      '--dsw-specific-gradient-start',
      '--dsw-specific-gradient-end',
      '--dsw-specific-gradient-1',
      '--dsw-specific-gradient-2',
      '--dsw-specific-gradient-3',
      '--dsw-specific-gradient-4',
      '--dsw-specific-gradient-5',
    ]) {
      document.body.style.removeProperty(token)
    }
  })
})

describe('encodeWallpaperFile', () => {
  it('reads a File as a data URL and rejects a non-string result', async () => {
    const bytes = Uint8Array.from(atob(PNG.split(',')[1]!), char => char.charCodeAt(0))
    const file = new File([bytes], 'dot.png', { type: 'image/png' })
    expect(await readFileAsDataUrl(file)).toMatch(/^data:image\/png;base64,/)

    class EmptyReader {
      result: ArrayBuffer = new ArrayBuffer(0)
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(): void { this.onload?.() }
    }
    vi.stubGlobal('FileReader', EmptyReader)
    expect(await readFileAsDataUrl(file)).toBe('')
  })

  it('returns null for a rejected type, a FileReader error, and a non-image payload', async () => {
    expect(await encodeWallpaperFile(new File(['x'], 'notes.txt', { type: 'text/plain' }))).toBeNull()

    class BoomReader {
      error = undefined
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(): void { this.onerror?.() }
    }
    vi.stubGlobal('FileReader', BoomReader)
    expect(await encodeWallpaperFile(new File(['x'], 'dot.png', { type: 'image/png' }))).toBeNull()
    vi.unstubAllGlobals()

    class TextReader {
      result = 'data:text/plain;base64,eA=='
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(): void { this.onload?.() }
    }
    vi.stubGlobal('FileReader', TextReader)
    expect(await encodeWallpaperFile(new File(['x'], 'dot.png'))).toBeNull()
  })

  it('keeps a valid data URL when canvas cannot downscale, and drops an oversized one', async () => {
    class PngReader {
      result = PNG
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(): void { this.onload?.() }
    }
    vi.stubGlobal('FileReader', PngReader)
    expect(await encodeWallpaperFile(new File(['x'], 'wall.webp', { type: 'image/webp' }))).toBe(PNG)

    class HugeReader {
      result = `data:image/png;base64,${'A'.repeat(MAX_WALLPAPER_DATA_URL_CHARS)}`
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(): void { this.onload?.() }
    }
    vi.stubGlobal('FileReader', HugeReader)
    expect(await encodeWallpaperFile(new File(['x'], 'big.jpg', { type: 'image/jpeg' }))).toBeNull()
  })
})

describe('downscaleWallpaper', () => {
  it('returns null without Image or document, on decode failure, and on a zero-size image', async () => {
    const originalImage = globalThis.Image
    const originalDocument = globalThis.document
    vi.stubGlobal('Image', undefined)
    expect(await downscaleWallpaper(PNG)).toBeNull()
    vi.stubGlobal('Image', originalImage)
    vi.stubGlobal('document', undefined)
    expect(await downscaleWallpaper(PNG)).toBeNull()
    vi.stubGlobal('document', originalDocument)

    class FailImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onerror?.()) }
    }
    vi.stubGlobal('Image', FailImage)
    expect(await downscaleWallpaper(PNG)).toBeNull()

    class EmptyImage {
      width = 0
      height = 0
      naturalWidth = 0
      naturalHeight = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onload?.()) }
    }
    vi.stubGlobal('Image', EmptyImage)
    expect(await downscaleWallpaper(PNG)).toBeNull()

    class AlreadyCompleteImage {
      complete = true
      width = 0
      height = 0
      naturalWidth = 0
      naturalHeight = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { /* decode already finished */ }
    }
    vi.stubGlobal('Image', AlreadyCompleteImage)
    expect(await downscaleWallpaper(PNG)).toBeNull()

    class DoubleCallbackImage {
      width = 0
      height = 0
      naturalWidth = 0
      naturalHeight = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        const load = this.onload
        const fail = this.onerror
        load?.()
        fail?.()
      }
    }
    vi.stubGlobal('Image', DoubleCallbackImage)
    expect(await downscaleWallpaper(PNG)).toBeNull()
  })

  it('draws onto a canvas and rejects a missing context, a throwing export, or a bad export', async () => {
    class OkImage {
      width = 64
      height = 32
      naturalWidth = 64
      naturalHeight = 32
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onload?.()) }
    }
    vi.stubGlobal('Image', OkImage)
    const createElement = Reflect.get(document, 'createElement').bind(document)

    const missingContextSpy = vi.spyOn(htmlDocument, 'createElement')
    missingContextSpy.mockImplementation((tag: string) => {
      if (tag !== 'canvas') return createElement(tag)
      return { getContext: () => null } as unknown as HTMLCanvasElement
    })
    expect(await downscaleWallpaper(PNG)).toBeNull()
    missingContextSpy.mockRestore()

    const throwingSpy = vi.spyOn(htmlDocument, 'createElement')
    throwingSpy.mockImplementation((tag: string) => {
      if (tag !== 'canvas') return createElement(tag)
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => undefined }),
        toDataURL: () => { throw new Error('tainted') },
      } as unknown as HTMLCanvasElement
    })
    expect(await downscaleWallpaper(PNG)).toBeNull()
    throwingSpy.mockRestore()

    const badExportSpy = vi.spyOn(htmlDocument, 'createElement')
    badExportSpy.mockImplementation((tag: string) => {
      if (tag !== 'canvas') return createElement(tag)
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => undefined }),
        toDataURL: () => 'not-an-image',
      } as unknown as HTMLCanvasElement
    })
    expect(await downscaleWallpaper(PNG)).toBeNull()
    badExportSpy.mockRestore()

    const okSpy = vi.spyOn(htmlDocument, 'createElement')
    okSpy.mockImplementation((tag: string) => {
      if (tag !== 'canvas') return createElement(tag)
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => undefined }),
        toDataURL: () => PNG,
      } as unknown as HTMLCanvasElement
    })
    expect(await downscaleWallpaper(PNG)).toBe(PNG)
  })

  it('aborts downscale/crop cleanly, closes late ImageBitmaps, revokes Blob ObjectURLs, and clears wallpaper layer buffers', async () => {
    const controller = new AbortController()
    controller.abort()
    expect(await downscaleWallpaper(PNG, { signal: controller.signal })).toBeNull()
    expect(await cropWallpaper(PNG, { sx: 0, sy: 0, sw: 1, sh: 1 }, { signal: controller.signal })).toBeNull()

    // Late ImageBitmap arriving after abort must be closed immediately.
    const lateClose = vi.fn()
    let resolveBitmap: (bmp: ImageBitmap) => void = () => {}
    vi.stubGlobal('createImageBitmap', () => new Promise<ImageBitmap>((resolve) => { resolveBitmap = resolve }))
    const bitmapAbort = new AbortController()
    const pendingBitmap = decodeWallpaperBitmap(new Blob(['img'], { type: 'image/png' }), { signal: bitmapAbort.signal })
    bitmapAbort.abort()
    resolveBitmap({ width: 10, height: 10, close: lateClose } as unknown as ImageBitmap)
    expect(await pendingBitmap).toBeNull()
    expect(lateClose).toHaveBeenCalledOnce()

    // Without createImageBitmap, Blob decode revokes its temporary ObjectURL in finally.
    vi.stubGlobal('createImageBitmap', undefined)
    const createObjectURL = vi.fn(() => 'blob:wallpaper-temp')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onerror?.()) }
    })
    expect(await decodeWallpaperBitmap(new Blob(['x'], { type: 'image/png' }))).toBeNull()
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:wallpaper-temp')

    // Dispose releases in-flight decode handles and zeroes layer canvas dimensions.
    const releasedImages: Array<{ removeAttribute: ReturnType<typeof vi.fn> }> = []
    vi.stubGlobal('Image', class {
      complete = false
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      removeAttribute = vi.fn()
      set src(_value: string) { releasedImages.push(this) }
    })
    applyWallpaperLayer({ wallpaperImage: PNG, wallpaperBlur: 0, wallpaperPixelate: 0 })
    const layerCanvas = document.getElementById(WALLPAPER_INNER_ID) as HTMLCanvasElement
    layerCanvas.width = 64
    layerCanvas.height = 36
    disposeWallpaperLayer()
    expect(releasedImages[0]?.removeAttribute).toHaveBeenCalledWith('src')
    expect(layerCanvas.width).toBe(0)
    expect(layerCanvas.height).toBe(0)
  })
})
