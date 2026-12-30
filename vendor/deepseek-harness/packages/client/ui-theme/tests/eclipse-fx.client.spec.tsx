// @vitest-environment jsdom
/** Cinema eclipse transition engine, persistent dark starfield, and EclipseToggle component. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ECLIPSE_FX_ATTR,
  ECLIPSE_FX_LAYER_ID,
  ECLIPSE_THEME_FLIPPING_ATTR,
  applyEclipseFxState,
  disposeEclipseFxLayer,
  getEclipseVisualState,
  triggerEclipseTransition,
} from '../src/eclipse-fx.ts'
import { EclipseToggle } from '../src/client/EclipseToggle.tsx'

let rafSeq = 0
let nowClock = 0
const rafCallbacks = new Map<number, FrameRequestCallback>()
let cancelledIds: number[] = []
let reducedMotion = false

function stubMatchMedia(reduced: boolean): void {
  reducedMotion = reduced
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }))
}

function stubCanvas2d(webgl?: object) {
  const glCanvases = new WeakSet<HTMLCanvasElement>()
  const painted = new WeakSet<HTMLCanvasElement>()
  const grad = { addColorStop: () => undefined }
  const ctx2d = {
    save: () => undefined,
    restore: () => undefined,
    setTransform: () => undefined,
    clearRect: () => undefined,
    fillRect: () => undefined,
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    arc: () => undefined,
    rect: () => undefined,
    roundRect: () => undefined,
    clip: () => undefined,
    fill: () => undefined,
    stroke: () => undefined,
    drawImage: () => undefined,
    createRadialGradient: () => grad,
    globalCompositeOperation: 'source-over',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    shadowColor: '',
    shadowBlur: 0,
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation((function (this: HTMLCanvasElement, kind: string) {
      if (webgl !== undefined && kind === 'webgl' && !painted.has(this)) {
        glCanvases.add(this)
        return webgl
      }
      if (kind !== '2d' || glCanvases.has(this)) return null
      return { ...ctx2d, clearRect: () => { painted.add(this) } }
    }) as never)
  return { glCanvases, painted }
}

function stepRaf(ms: number): void {
  nowClock = ms
  const batch = [...rafCallbacks.entries()]
  rafCallbacks.clear()
  for (const [, cb] of batch) {
    cb(ms)
  }
}

beforeEach(() => {
  rafSeq = 0
  nowClock = 100
  rafCallbacks.clear()
  cancelledIds = []
  vi.spyOn(performance, 'now').mockImplementation(() => nowClock)
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    rafSeq += 1
    rafCallbacks.set(rafSeq, cb)
    return rafSeq
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    cancelledIds.push(id)
    rafCallbacks.delete(id)
  })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  stubMatchMedia(false)
  stubCanvas2d()
  applyEclipseFxState({ colorScheme: 'light', minimalMode: false })
})

afterEach(() => {
  cleanup()
  disposeEclipseFxLayer()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('eclipse-fx overlay lifecycle', () => {
  it('mounts persistent starfield in dark mode and removes it completely in light mode', () => {
    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    const layer = document.getElementById(ECLIPSE_FX_LAYER_ID)
    expect(layer).not.toBeNull()
    expect(layer?.getAttribute(ECLIPSE_FX_ATTR)).toBe('ambient')
    // The wallpaper-backed app is at 1. Floating menus start at 100.
    expect(Number(layer?.style.zIndex)).toBeGreaterThan(1)
    expect(Number(layer?.style.zIndex)).toBeLessThan(100)
    expect(rafCallbacks.size).toBeGreaterThan(0)

    applyEclipseFxState({ colorScheme: 'light', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(cancelledIds.length).toBeGreaterThan(0)
    expect(rafCallbacks.size).toBe(0)
  })

  it('tears down overlay in minimalMode and restores it in dark mode when disabled', () => {
    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).not.toBeNull()

    applyEclipseFxState({ colorScheme: 'dark', minimalMode: true })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)

    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).not.toBeNull()
  })

  it('leaves no DOM residue and commits synchronously when prefers-reduced-motion is reduce', () => {
    stubMatchMedia(true)
    const onCommitTheme = vi.fn()
    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()

    triggerEclipseTransition({
      targetMode: 'light',
      origin: { x: 400, y: 200, sunR: 14 },
      onCommitTheme,
    })
    expect(onCommitTheme).toHaveBeenCalledTimes(1)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(document.documentElement.hasAttribute(ECLIPSE_THEME_FLIPPING_ATTR)).toBe(false)
  })

  it('commits onCommitTheme at totality when immediateCommit is false and synchronously when true', () => {
    const deferredCommit = vi.fn()
    triggerEclipseTransition({
      targetMode: 'dark',
      origin: { x: 300, y: 180, sunR: 14 },
      onCommitTheme: deferredCommit,
      immediateCommit: false,
    })
    expect(deferredCommit).not.toHaveBeenCalled()
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).not.toBeNull()
    const transitionLayer = document.getElementById(ECLIPSE_FX_LAYER_ID)!
    expect(Number(transitionLayer.style.zIndex)).toBeGreaterThan(1100)

    // Before totality (25% of 1350ms = 337.5ms)
    stepRaf(100 + 300)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)?.getAttribute(ECLIPSE_FX_ATTR)).toBe('transition')
    expect(deferredCommit).not.toHaveBeenCalled()
    expect(getEclipseVisualState().slide).toBeGreaterThan(0.5)

    // At totality (34% of 1350ms = 459ms)
    stepRaf(100 + 470)
    expect(deferredCommit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(ECLIPSE_THEME_FLIPPING_ATTR)).toBe(true)

    // Next frame lifts the transient flip guard.
    stepRaf(100 + 486)
    expect(document.documentElement.hasAttribute(ECLIPSE_THEME_FLIPPING_ATTR)).toBe(false)

    // Finish dark transition -> stays mounted for starfield.
    stepRaf(100 + 1400)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)?.getAttribute(ECLIPSE_FX_ATTR)).toBe('ambient')
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBe(transitionLayer)
    expect(Number(transitionLayer.style.zIndex)).toBeLessThan(100)

    const immediateCommit = vi.fn()
    triggerEclipseTransition({
      targetMode: 'light',
      origin: { x: 300, y: 180, sunR: 14 },
      onCommitTheme: immediateCommit,
      immediateCommit: true,
    })
    expect(immediateCommit).toHaveBeenCalledTimes(1)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)?.getAttribute(ECLIPSE_FX_ATTR)).toBe('transition')

    // Complete dark -> light dissipation -> canvas unmounted & rAF released.
    stepRaf(100 + 1400 + 1200)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
  })

  it('disposeEclipseFxLayer removes canvas and clears data-dsh-theme-flipping', () => {
    document.documentElement.setAttribute(ECLIPSE_THEME_FLIPPING_ATTR, '')
    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).not.toBeNull()

    disposeEclipseFxLayer()
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(document.documentElement.hasAttribute(ECLIPSE_THEME_FLIPPING_ATTR)).toBe(false)
    expect(rafCallbacks.size).toBe(0)
  })
})

describe('EclipseToggle component', () => {
  const t = (key: string) => (key === 'appearance.eclipseToggle' ? '日食明暗切换' : key)

  it.each(['compile', 'link', 'lost'])('keeps the switch painted after WebGL %s failure', (failure) => {
    const noop = () => undefined
    const gl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2,
      createShader: (type: number) => ({ type }),
      shaderSource: noop, compileShader: noop, deleteShader: vi.fn(),
      getShaderParameter: (shader: { type: number }) => failure !== 'compile' || shader.type === 1,
      createProgram: () => ({}), attachShader: noop, linkProgram: noop, deleteProgram: vi.fn(),
      getProgramParameter: () => failure !== 'link',
      createBuffer: () => ({}), bindBuffer: noop, bufferData: noop, useProgram: noop, deleteBuffer: vi.fn(),
      getAttribLocation: () => 0, enableVertexAttribArray: noop, vertexAttribPointer: noop,
      getUniformLocation: () => null, viewport: noop, clearColor: noop, clear: noop, uniform2f: noop, uniform1f: noop, drawArrays: vi.fn(),
    }
    const { glCanvases, painted } = stubCanvas2d(gl)
    const onToggle = vi.fn()
    render(<EclipseToggle resolvedMode="light" minimalMode={true} t={t} onToggle={onToggle} />)
    const button = screen.getByRole('switch')
    button.focus()
    if (failure === 'lost') {
      const original = button.querySelector('canvas')
      if (original === null) throw new Error('Missing WebGL canvas')
      expect(glCanvases.has(original)).toBe(true)
      expect(gl.drawArrays).toHaveBeenCalled()
      fireEvent(original, new Event('webglcontextlost'))
      expect(gl.deleteBuffer).toHaveBeenCalledOnce()
    }
    const fallback = button.querySelector('canvas')
    if (fallback === null) throw new Error('Missing 2D canvas')
    expect(glCanvases.has(fallback)).toBe(false)
    expect(painted.has(fallback)).toBe(true)
    expect(gl.deleteShader).toHaveBeenCalledTimes(2)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(failure === 'compile' ? 0 : 1)
    expect(document.activeElement).toBe(button)
    fireEvent.click(button)
    expect(onToggle).toHaveBeenCalledWith('dark')
  })

  it('syncs role="switch" aria-checked and commits via totality transition normally', () => {
    const onToggle = vi.fn()
    const view = render(
      <EclipseToggle resolvedMode="light" minimalMode={false} t={t} onToggle={onToggle} />,
    )
    const toggle = screen.getByRole('switch', { name: '日食明暗切换' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(toggle)
    expect(onToggle).not.toHaveBeenCalled()
    stepRaf(100 + 470)
    expect(onToggle).toHaveBeenCalledWith('dark')

    view.rerender(<EclipseToggle resolvedMode="dark" minimalMode={false} t={t} onToggle={onToggle} />)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('commits immediately when minimalMode is enabled', () => {
    const onToggle = vi.fn()
    render(<EclipseToggle resolvedMode="light" minimalMode={true} t={t} onToggle={onToggle} />)
    fireEvent.click(screen.getByRole('switch', { name: '日食明暗切换' }))
    expect(onToggle).toHaveBeenCalledWith('dark')
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
  })
})
