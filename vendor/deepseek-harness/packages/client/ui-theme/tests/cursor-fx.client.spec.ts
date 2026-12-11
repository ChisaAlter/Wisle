// @vitest-environment jsdom
/** Pointer-effects layer: clamps, palette, and the shared fullscreen layer lifecycle. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyCursorFxLayer, clampCursorEffectSize, clampCursorEffectSpeed,
  CURSOR_FX_ATTR, CURSOR_FX_LAYER_ID, isCursorEffect, isCursorEffectPreset,
  mountCursorFx, resolveCursorFxPalette, sanitizeCursorEffectColors,
} from '../src/cursor-fx.ts'

const EXTRAS = {
  cursorEffectEnabled: true,
  cursorEffect: 'trail',
  cursorEffectColors: ['#112233'],
  cursorEffectSpeed: 100,
  cursorEffectSize: 100,
}

let rafId = 0
const rafCallbacks = new Map<number, FrameRequestCallback>()
let fillRects = 0

/** Run every queued animation frame once with the given timestamp. */
function stepFrames(time = 16): void {
  const callbacks = [...rafCallbacks.values()]
  rafCallbacks.clear()
  for (const cb of callbacks) cb(time)
}

function stub2d(): void {
  const context = {
    setTransform: () => undefined,
    clearRect: () => undefined,
    fillRect: () => { fillRects += 1 },
    globalAlpha: 1,
    fillStyle: '',
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(((kind: string) => (kind === '2d' ? context : null)) as never)
}

function sizeCanvas(canvas: HTMLCanvasElement): void {
  Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 800 })
  Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 600 })
}

describe('cursor fx clamps and palette', () => {
  it('clamps speed and size into the slider ranges with finite fallbacks', () => {
    expect(clampCursorEffectSpeed(999)).toBe(300)
    expect(clampCursorEffectSpeed(0)).toBe(20)
    expect(clampCursorEffectSpeed(Number.NaN)).toBe(100)
    expect(clampCursorEffectSize(999)).toBe(300)
    expect(clampCursorEffectSize(0)).toBe(25)
    expect(clampCursorEffectSize(Number.NaN)).toBe(100)
  })

  it('sanitizes the palette: hex only, lowercased, capped at six slots', () => {
    expect(sanitizeCursorEffectColors(['#A1B2C3', 'junk', '#102030'])).toEqual(['#a1b2c3', '#102030'])
    expect(sanitizeCursorEffectColors(['#111111', '#222222', '#333333', '#444444', '#555555', '#666666', '#777777']))
      .toHaveLength(6)
    expect(sanitizeCursorEffectColors([])).toEqual([])
    expect(sanitizeCursorEffectColors(undefined)).toEqual([])
  })

  it('accepts only the known effect and preset slugs', () => {
    expect(isCursorEffect('trail')).toBe(true)
    expect(isCursorEffect('splash')).toBe(true)
    expect(isCursorEffect('meteors')).toBe(false)
    expect(isCursorEffectPreset('ocean')).toBe(true)
    expect(isCursorEffectPreset('bogus')).toBe(false)
  })

  it('resolves custom colors and falls back to a neutral palette off-DOM', () => {
    expect(resolveCursorFxPalette(['#A1B2C3', '#102030'])).toEqual(['#a1b2c3', '#102030'])
    // jsdom exposes no theme tokens: the empty palette resolves neutral.
    expect(resolveCursorFxPalette([])).toEqual(['#888888'])
  })
})

describe('resolveCursorFxPalette theme accent', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubTokens(values: Record<string, string>): void {
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (name: string) => values[name] ?? '',
    }))
  }

  it('lowercases a hex accent', () => {
    stubTokens({ '--dsw-alias-brand-primary': '#A1B2C3' })
    expect(resolveCursorFxPalette([])).toEqual(['#a1b2c3'])
  })

  it('expands a shorthand hex accent', () => {
    stubTokens({ '--dsw-alias-brand-primary': '#aBc' })
    expect(resolveCursorFxPalette([])).toEqual(['#aabbcc'])
  })

  it('follows var() hops to a concrete color', () => {
    stubTokens({ '--dsw-alias-brand-primary': 'var(--accent-deep)', '--accent-deep': '#102030' })
    expect(resolveCursorFxPalette([])).toEqual(['#102030'])
  })

  it('falls back neutral when var() hops never resolve', () => {
    stubTokens({ '--dsw-alias-brand-primary': 'var(--loop)', '--loop': 'var(--loop)' })
    expect(resolveCursorFxPalette([])).toEqual(['#888888'])
  })
})

describe('mountCursorFx', () => {
  beforeEach(() => {
    rafId = 0
    fillRects = 0
    rafCallbacks.clear()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafId += 1
      rafCallbacks.set(rafId, cb)
      return rafId
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { rafCallbacks.delete(id) })
    stub2d()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('retunes a live engine and ignores stale ticks after dispose', () => {
    const canvas = document.createElement('canvas')
    sizeCanvas(canvas)
    const handle = mountCursorFx(canvas, 'trail', { colors: [], speed: 100, size: 100 })
    handle.pointerMove(10, 10)
    handle.update({ colors: [], speed: 200, size: 50 })
    handle.pointerMove(60, 60)
    handle.pointerDown(60, 60)
    stepFrames()
    expect(fillRects).toBeGreaterThan(0)
    const stale = rafCallbacks.get(rafId)
    handle.dispose()
    handle.dispose()
    // A frame queued before dispose still runs once: the guard eats it.
    stale?.(16)
  })

  it('returns an inert handle without requestAnimationFrame', () => {
    vi.stubGlobal('requestAnimationFrame', undefined)
    const handle = mountCursorFx(
      document.createElement('canvas'), 'trail',
      { colors: ['#112233'], speed: 100, size: 100 },
    )
    expect(() => {
      handle.update({ colors: ['#112233'], speed: 100, size: 100 })
      handle.pointerMove(1, 2)
      handle.pointerDown(1, 2)
      handle.dispose()
    }).not.toThrow()
  })

  it('caches layout reads across pointer moves and ticks, and refreshes on resize and ResizeObserver', () => {
    const callbacks: ResizeObserverCallback[] = []
    const disconnect = vi.fn()
    class ResizeObserverStub {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void { disconnect() }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)

    const canvas = document.createElement('canvas')
    let width = 800
    let height = 600
    let left = 10
    let top = 20
    const readWidth = vi.fn(() => width)
    const readHeight = vi.fn(() => height)
    const readRect = vi.fn(() => ({
      left, top, right: left + width, bottom: top + height,
      width, height, x: left, y: top, toJSON: () => ({}),
    }))
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, get: readWidth })
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, get: readHeight })
    vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(readRect)

    const handle = mountCursorFx(canvas, 'trail', { colors: ['#112233'], speed: 100, size: 100 })
    handle.pointerMove(100, 100)
    handle.pointerMove(200, 150)
    handle.pointerMove(300, 200)
    stepFrames()

    expect(fillRects).toBeGreaterThan(0)
    expect(readWidth).toHaveBeenCalledTimes(1)
    expect(readHeight).toHaveBeenCalledTimes(1)
    expect(readRect).toHaveBeenCalledTimes(1)
    expect(canvas.width).toBe(800)
    expect(canvas.height).toBe(600)

    width = 1000
    height = 700
    left = 30
    top = 40
    window.dispatchEvent(new Event('resize'))
    handle.pointerMove(320, 220)
    stepFrames()

    expect(readWidth).toHaveBeenCalledTimes(2)
    expect(readHeight).toHaveBeenCalledTimes(2)
    expect(readRect).toHaveBeenCalledTimes(2)
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(700)

    width = 640
    height = 480
    for (const cb of callbacks) cb([], undefined as never)
    handle.pointerMove(340, 240)
    stepFrames()

    expect(readWidth).toHaveBeenCalledTimes(3)
    expect(readHeight).toHaveBeenCalledTimes(3)
    expect(readRect).toHaveBeenCalledTimes(3)
    expect(canvas.width).toBe(640)
    expect(canvas.height).toBe(480)

    handle.dispose()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })
})

describe('applyCursorFxLayer', () => {
  beforeEach(() => {
    rafId = 0
    fillRects = 0
    rafCallbacks.clear()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafId += 1
      rafCallbacks.set(rafId, cb)
      return rafId
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { rafCallbacks.delete(id) })
    stub2d()
  })

  afterEach(() => {
    applyCursorFxLayer({ cursorEffectEnabled: false })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('mounts the layer for the chosen effect and removes it when disabled', () => {
    applyCursorFxLayer(EXTRAS)
    const layer = document.getElementById(CURSOR_FX_LAYER_ID)
    expect(layer).not.toBeNull()
    expect(layer?.getAttribute(CURSOR_FX_ATTR)).toBe('trail')
    applyCursorFxLayer({ ...EXTRAS, cursorEffectEnabled: false })
    expect(document.getElementById(CURSOR_FX_LAYER_ID)).toBeNull()
  })

  it('paints cells on pointer motion and reuses the layer across updates', () => {
    applyCursorFxLayer(EXTRAS)
    const layer = document.getElementById(CURSOR_FX_LAYER_ID)
    sizeCanvas(layer?.querySelector('canvas') as HTMLCanvasElement)
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 40, clientY: 40 }))
    stepFrames()
    expect(fillRects).toBeGreaterThan(0)
    applyCursorFxLayer({ ...EXTRAS, cursorEffectSpeed: 200 })
    expect(document.getElementById(CURSOR_FX_LAYER_ID)).toBe(layer)
  })

  it('drops the layer entirely when the switched-to effect cannot mount', () => {
    applyCursorFxLayer(EXTRAS)
    applyCursorFxLayer({ ...EXTRAS, cursorEffect: 'splash' })
    // jsdom has no WebGL: the fluid engine fails closed, the old layer is
    // torn down, and no replacement enters the DOM.
    expect(document.getElementById(CURSOR_FX_LAYER_ID)).toBeNull()
  })

  it('interpolates the trail between moves and stamps again on pointerdown', () => {
    applyCursorFxLayer(EXTRAS)
    const layer = document.getElementById(CURSOR_FX_LAYER_ID)
    sizeCanvas(layer?.querySelector('canvas') as HTMLCanvasElement)
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 10, clientY: 10 }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 300, clientY: 10 }))
    window.dispatchEvent(new MouseEvent('pointerdown', { clientX: 300, clientY: 10 }))
    stepFrames()
    expect(fillRects).toBeGreaterThan(0)
  })

  it('expires stamped cells once their fade lifetime passes', () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000)
    applyCursorFxLayer({ ...EXTRAS, cursorEffectSpeed: 300 })
    const layer = document.getElementById(CURSOR_FX_LAYER_ID)
    sizeCanvas(layer?.querySelector('canvas') as HTMLCanvasElement)
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 40, clientY: 40 }))
    stepFrames()
    expect(fillRects).toBeGreaterThan(0)
    const painted = fillRects
    now.mockReturnValue(10_000)
    stepFrames()
    // Every cell outlived its fade: the frame clears without repainting.
    expect(fillRects).toBe(painted)
  })

  it('stops stamping once the live-cell cap is reached', () => {
    applyCursorFxLayer({ ...EXTRAS, cursorEffectSize: 25 })
    const layer = document.getElementById(CURSOR_FX_LAYER_ID)
    sizeCanvas(layer?.querySelector('canvas') as HTMLCanvasElement)
    // cellPx is 6 at size 25: vertical sweeps 50px apart fill over 4000
    // cells, so the tail sweeps run into the cap guard inside stamp().
    for (let x = 0; x <= 800; x += 50) {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: 0 }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: 600 }))
    }
    stepFrames()
    expect(fillRects).toBeGreaterThan(0)
  })

  it('defaults absent tunables, unknown slugs, and a zero devicePixelRatio', () => {
    const dpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 0 })
    try {
      applyCursorFxLayer({ cursorEffectEnabled: true, cursorEffect: 'bogus' })
      const layer = document.getElementById(CURSOR_FX_LAYER_ID)
      expect(layer?.getAttribute(CURSOR_FX_ATTR)).toBe('trail')
      sizeCanvas(layer?.querySelector('canvas') as HTMLCanvasElement)
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 5, clientY: 5 }))
      stepFrames()
      expect(fillRects).toBeGreaterThan(0)
    } finally {
      if (dpr !== undefined) Object.defineProperty(window, 'devicePixelRatio', dpr)
    }
  })

  it('leaves no residue while reduced motion is preferred', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    applyCursorFxLayer(EXTRAS)
    expect(document.getElementById(CURSOR_FX_LAYER_ID)).toBeNull()
  })

  it('leaves no residue without canvas support', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)
    applyCursorFxLayer(EXTRAS)
    expect(document.getElementById(CURSOR_FX_LAYER_ID)).toBeNull()
  })
})

describe('mountFluidCursor resource lifecycle and pause gates', () => {
  interface MockGlStats {
    liveTextures: Set<object>
    liveFramebuffers: Set<object>
    texAllocSizes: Array<{ width: number; height: number }>
    drawCalls: number
    lost: boolean
  }

  function createMockWebGL2(canvas: HTMLCanvasElement): { gl: WebGL2RenderingContext; stats: MockGlStats } {
    const stats: MockGlStats = {
      liveTextures: new Set(),
      liveFramebuffers: new Set(),
      texAllocSizes: [],
      drawCalls: 0,
      lost: false,
    }
    const gl = {
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      NEAREST: 0x2600,
      LINEAR: 0x2601,
      CLAMP_TO_EDGE: 0x812f,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      RGBA: 0x1908,
      RG: 0x8227,
      RED: 0x1903,
      RGBA16F: 0x881a,
      RG16F: 0x822f,
      R16F: 0x822d,
      HALF_FLOAT: 0x140b,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      ARRAY_BUFFER: 0x8892,
      ELEMENT_ARRAY_BUFFER: 0x8893,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TRIANGLES: 0x0004,
      UNSIGNED_SHORT: 0x1403,
      COLOR_BUFFER_BIT: 0x4000,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      ACTIVE_UNIFORMS: 0x8b86,
      get drawingBufferWidth() { return canvas.width },
      get drawingBufferHeight() { return canvas.height },
      drawBuffers: () => undefined,
      getExtension: (name: string) => {
        if (name === 'WEBGL_lose_context') return { loseContext: () => { stats.lost = true } }
        return {}
      },
      createTexture: () => {
        const tex = { id: stats.texAllocSizes.length }
        stats.liveTextures.add(tex)
        return tex
      },
      deleteTexture: (tex: object | null) => {
        if (tex !== null) stats.liveTextures.delete(tex)
      },
      createFramebuffer: () => {
        const fbo = { id: stats.liveFramebuffers.size }
        stats.liveFramebuffers.add(fbo)
        return fbo
      },
      deleteFramebuffer: (fbo: object | null) => {
        if (fbo !== null) stats.liveFramebuffers.delete(fbo)
      },
      bindTexture: () => undefined,
      activeTexture: () => undefined,
      texParameteri: () => undefined,
      texImage2D: (_t: number, _l: number, _ifmt: number, w: number, h: number) => {
        stats.texAllocSizes.push({ width: w, height: h })
      },
      bindFramebuffer: () => undefined,
      framebufferTexture2D: () => undefined,
      checkFramebufferStatus: () => 0x8cd5,
      createShader: () => ({}),
      shaderSource: () => undefined,
      compileShader: () => undefined,
      createProgram: () => ({}),
      attachShader: () => undefined,
      linkProgram: () => undefined,
      getProgramParameter: () => 0,
      getActiveUniform: () => null,
      getUniformLocation: () => null,
      useProgram: () => undefined,
      createBuffer: () => ({}),
      bindBuffer: () => undefined,
      bufferData: () => undefined,
      vertexAttribPointer: () => undefined,
      enableVertexAttribArray: () => undefined,
      viewport: () => undefined,
      clear: () => undefined,
      disable: () => undefined,
      enable: () => undefined,
      blendFunc: () => undefined,
      drawElements: () => { stats.drawCalls += 1 },
      uniform1i: () => undefined,
      uniform1f: () => undefined,
      uniform2f: () => undefined,
      uniform3f: () => undefined,
    } as unknown as WebGL2RenderingContext
    return { gl, stats }
  }

  beforeEach(() => {
    rafId = 0
    rafCallbacks.clear()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafId += 1
      rafCallbacks.set(rafId, cb)
      return rafId
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { rafCallbacks.delete(id) })
  })

  afterEach(() => {
    document.documentElement.removeAttribute('data-dshd-window-hidden')
    document.documentElement.removeAttribute('data-dsh-low-power-gpu')
    delete (globalThis as { dshDesktop?: unknown }).dshDesktop
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('deletes old textures/FBOs across format probes, resizes, and dispose, and caches canvas geometry via ResizeObserver', () => {
    const callbacks: ResizeObserverCallback[] = []
    const disconnect = vi.fn()
    class ResizeObserverStub {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void { disconnect() }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)

    const canvas = document.createElement('canvas')
    let width = 800
    let height = 400
    const readRect = vi.fn(() => ({
      left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}),
    }))
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, get: () => width })
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, get: () => height })
    vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(readRect)

    const { gl, stats } = createMockWebGL2(canvas)
    vi.spyOn(canvas, 'getContext').mockImplementation(((kind: string) => (kind === 'webgl2' ? gl : null)) as never)

    const handle = mountCursorFx(canvas, 'splash', { colors: ['#112233'], speed: 100, size: 100 })
    // Probe textures/FBOs are immediately deleted; only live sim+dye FBOs (8 total) remain.
    expect(stats.liveTextures.size).toBe(8)
    expect(stats.liveFramebuffers.size).toBe(8)
    // Normal GPU uses DYE_RESOLUTION = 720 (never 1440): 2:1 aspect => 1440x720.
    expect(stats.texAllocSizes.some(s => s.height === 720 && s.width === 1440)).toBe(true)
    expect(stats.texAllocSizes.some(s => s.height === 1440)).toBe(false)

    // Repeated pointer moves reuse cached geometry without re-querying layout.
    expect(readRect).toHaveBeenCalledTimes(1)
    handle.pointerMove(100, 100)
    handle.pointerMove(150, 120)
    handle.pointerMove(200, 140)
    expect(readRect).toHaveBeenCalledTimes(1)

    // Resizing via ResizeObserver replaces FBOs without leaking live GPU objects.
    for (const [nextW, nextH] of [[1000, 500], [600, 400], [1200, 600]] as const) {
      width = nextW
      height = nextH
      for (const cb of callbacks) cb([], undefined as never)
      stepFrames()
      expect(stats.liveTextures.size).toBe(8)
      expect(stats.liveFramebuffers.size).toBe(8)
    }

    handle.dispose()
    expect(stats.liveTextures.size).toBe(0)
    expect(stats.liveFramebuffers.size).toBe(0)
    expect(stats.lost).toBe(true)
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('scales down dye resolution and pressure iterations on low-power GPUs and pauses on window-hidden and blur', async () => {
    document.documentElement.setAttribute('data-dsh-low-power-gpu', '')
    const canvas = document.createElement('canvas')
    sizeCanvas(canvas)
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
    })
    const { gl, stats } = createMockWebGL2(canvas)
    vi.spyOn(canvas, 'getContext').mockImplementation(((kind: string) => (kind === 'webgl2' ? gl : null)) as never)

    const handle = mountCursorFx(canvas, 'splash', { colors: ['#112233'], speed: 100, size: 100 })
    // 800x600 aspect 4:3 with LOW_POWER_DYE_RESOLUTION = 512 => 683x512.
    expect(stats.texAllocSizes.some(s => s.height === 512 && s.width === 683)).toBe(true)

    handle.pointerMove(100, 100)
    expect(rafCallbacks.size).toBe(1)

    // Blur immediately cancels the loop; focus resumes it within the idle tail.
    window.dispatchEvent(new Event('blur'))
    expect(rafCallbacks.size).toBe(0)
    window.dispatchEvent(new Event('focus'))
    expect(rafCallbacks.size).toBe(1)

    // html[data-dshd-window-hidden] cancels the loop and removing it resumes.
    document.documentElement.setAttribute('data-dshd-window-hidden', '')
    await Promise.resolve()
    expect(rafCallbacks.size).toBe(0)
    document.documentElement.removeAttribute('data-dshd-window-hidden')
    await Promise.resolve()
    expect(rafCallbacks.size).toBe(1)

    // One stepped frame runs 10 low-power pressure iterations + 7 other passes + 1 splat + 1 display = 20 draws max.
    stats.drawCalls = 0
    stepFrames()
    expect(stats.drawCalls).toBeLessThanOrEqual(20)

    handle.dispose()
  })
})
