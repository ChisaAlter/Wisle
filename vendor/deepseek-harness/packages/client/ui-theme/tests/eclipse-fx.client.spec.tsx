// @vitest-environment jsdom
/** Cinema eclipse transition engine (no persistent stars, smooth palette commit), and EclipseToggle. */
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ECLIPSE_FX_ATTR,
  ECLIPSE_FX_LAYER_ID,
  applyEclipseFxState,
  cancelEclipseTransition,
  disposeEclipseFxLayer,
  getEclipseInFlightTarget,
  getEclipseVisualState,
  triggerEclipseTransition,
} from '../src/eclipse-fx.ts'
import { THEME_TRANSITION_ATTR, resetThemeTransition } from '../src/theme-transition.ts'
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
  resetThemeTransition()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('eclipse-fx overlay lifecycle (no persistent ambient starfield)', () => {
  it('never mounts an ambient star layer when settling or applying dark scheme', () => {
    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(document.querySelector(`[${ECLIPSE_FX_ATTR}]`)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
    expect(getEclipseVisualState().slide).toBe(1)
    expect(getEclipseVisualState().corona).toBe(1)

    applyEclipseFxState({ colorScheme: 'light', minimalMode: false })
    expect(getEclipseVisualState().slide).toBe(0)
    expect(getEclipseVisualState().corona).toBe(0)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
  })

  it('leaves no DOM residue and commits synchronously under minimalMode and prefers-reduced-motion', () => {
    applyEclipseFxState({ colorScheme: 'dark', minimalMode: true })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)

    stubMatchMedia(true)
    const onCommitTheme = vi.fn()
    triggerEclipseTransition({
      targetMode: 'light',
      origin: { x: 400, y: 200, sunR: 14 },
      onCommitTheme,
    })
    expect(onCommitTheme).toHaveBeenCalledTimes(1)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(document.documentElement.hasAttribute('data-dsh-theme-flipping')).toBe(false)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
    expect(getEclipseVisualState().slide).toBe(0)
  })

  it('slides moon smoothly into totality, crossfades palette via data-dsh-theme-transition, and unmounts at end', () => {
    const deferredCommit = vi.fn()
    triggerEclipseTransition({
      targetMode: 'dark',
      origin: { x: 300, y: 180, sunR: 14 },
      onCommitTheme: deferredCommit,
      immediateCommit: false,
    })
    expect(deferredCommit).not.toHaveBeenCalled()
    const layer = document.getElementById(ECLIPSE_FX_LAYER_ID)!
    expect(layer.getAttribute(ECLIPSE_FX_ATTR)).toBe('transition')
    expect(getEclipseVisualState().slide).toBe(0)

    // Before totality: moon is sliding, palette not yet committed.
    stepRaf(100 + 150)
    expect(getEclipseVisualState().slide).toBeGreaterThan(0.05)
    expect(getEclipseVisualState().slide).toBeLessThan(1)
    expect(deferredCommit).not.toHaveBeenCalled()

    // Totality (p >= 0.34): palette commits via smooth CSS transition attribute, no flip guard.
    stepRaf(100 + 470)
    expect(deferredCommit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
    expect(document.documentElement.hasAttribute('data-dsh-theme-flipping')).toBe(false)

    // Near end: twilight starAlpha faded back to 0 so canvas removal causes no pop.
    stepRaf(100 + 1340)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).not.toBeNull()

    // End of transition: layer unmounts completely and rAF stops (0fps idle, no ambient stars).
    stepRaf(100 + 1400)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(document.querySelector('[data-dsh-eclipse-fx]')).toBeNull()
    expect(rafCallbacks.size).toBe(0)
    expect(getEclipseVisualState().slide).toBe(1)
    expect(getEclipseVisualState().corona).toBe(1)

    applyEclipseFxState({ colorScheme: 'dark', minimalMode: false })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
  })

  it('immediateCommit writes preference smoothly once without fast-forwarding moon to totality', () => {
    const commit = vi.fn()
    triggerEclipseTransition({
      targetMode: 'dark',
      origin: { x: 300, y: 180, sunR: 14 },
      onCommitTheme: commit,
      immediateCommit: true,
    })
    expect(commit).toHaveBeenCalledTimes(1)
    expect(getEclipseVisualState().slide).toBe(0)
    expect(getEclipseVisualState().corona).toBe(0)
    expect(document.documentElement.hasAttribute('data-dsh-theme-flipping')).toBe(false)

    stepRaf(100 + 200)
    expect(getEclipseVisualState().slide).toBeGreaterThan(0)
    expect(getEclipseVisualState().slide).toBeLessThan(1)

    stepRaf(100 + 1400)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
  })

  it('rapid dark -> light reversal before commit cancels dark write and slides moon back continuously', () => {
    const commitDark = vi.fn()
    const commitLight = vi.fn()
    triggerEclipseTransition({ targetMode: 'dark', onCommitTheme: commitDark, origin: { x: 100, y: 100, sunR: 14 } })
    stepRaf(100 + 200)
    const slideBeforeReverse = getEclipseVisualState().slide
    expect(slideBeforeReverse).toBeGreaterThan(0)
    expect(slideBeforeReverse).toBeLessThan(1)

    // Palette never went dark, so reversing to light restores light smoothly without a redundant dark->light palette write.
    triggerEclipseTransition({ targetMode: 'light', onCommitTheme: commitLight, origin: { x: 100, y: 100, sunR: 14 } })
    expect(getEclipseVisualState().slide).toBe(slideBeforeReverse)

    stepRaf(100 + 1500)
    expect(commitDark).not.toHaveBeenCalled()
    expect(commitLight).not.toHaveBeenCalled()
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
    expect(getEclipseVisualState().slide).toBe(0)
    expect(getEclipseVisualState().darkBlend).toBe(0)
  })

  it('rapid reversal after totality commit crossfades back to light once and unmounts overlay', () => {
    const commitDark = vi.fn()
    const commitLight = vi.fn()
    triggerEclipseTransition({ targetMode: 'dark', onCommitTheme: commitDark, origin: { x: 100, y: 100, sunR: 14 } })
    stepRaf(100 + 600)
    expect(commitDark).toHaveBeenCalledTimes(1)
    expect(getEclipseVisualState().slide).toBe(1)

    triggerEclipseTransition({ targetMode: 'light', onCommitTheme: commitLight, origin: { x: 100, y: 100, sunR: 14 } })
    stepRaf(100 + 700)
    expect(commitLight).not.toHaveBeenCalled()
    stepRaf(100 + 1150)
    expect(commitLight).toHaveBeenCalledTimes(1)
    expect(commitDark).toHaveBeenCalledTimes(1)
    stepRaf(100 + 1800)
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
    expect(getEclipseVisualState().slide).toBe(0)
  })

  it('cancelEclipseTransition aborts the deferred write and settles visuals on the committed scheme', () => {
    const commitDark = vi.fn()
    triggerEclipseTransition({ targetMode: 'dark', onCommitTheme: commitDark, origin: { x: 100, y: 100, sunR: 14 } })
    stepRaf(100 + 200)
    expect(getEclipseInFlightTarget()).toBe('dark')

    cancelEclipseTransition()
    expect(getEclipseInFlightTarget()).toBeNull()
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
    expect(getEclipseVisualState().slide).toBe(0)
    expect(getEclipseVisualState().emergence).toBe(0)

    stepRaf(100 + 2000)
    expect(commitDark).not.toHaveBeenCalled()
    expect(getEclipseVisualState().slide).toBe(0)
  })

  it('disposeEclipseFxLayer removes canvas, palette transition attribute, and rAF', () => {
    triggerEclipseTransition({ targetMode: 'dark', onCommitTheme: () => {}, origin: { x: 300, y: 180, sunR: 14 } })
    stepRaf(100 + 470)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)

    disposeEclipseFxLayer()
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute('data-dsh-theme-flipping')).toBe(false)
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

  it('rapid double click before totality reverses to light instead of repeating dark', () => {
    const onToggle = vi.fn()
    render(<EclipseToggle resolvedMode="light" minimalMode={false} t={t} onToggle={onToggle} />)
    const toggle = screen.getByRole('switch', { name: '日食明暗切换' })

    fireEvent.click(toggle)
    expect(getEclipseInFlightTarget()).toBe('dark')
    act(() => { stepRaf(100 + 200) })
    expect(getEclipseVisualState().slide).toBeGreaterThan(0)

    fireEvent.click(toggle)
    expect(getEclipseInFlightTarget()).toBe('light')
    expect(getEclipseVisualState().corona).toBeLessThan(1)
    act(() => { stepRaf(100 + 2000) })

    expect(onToggle).not.toHaveBeenCalled()
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(rafCallbacks.size).toBe(0)
    expect(getEclipseVisualState().slide).toBe(0)
  })

  it('triple rapid clicks follow the latest requested direction and settle dark once', () => {
    function Host() {
      const [mode, setMode] = useState<'light' | 'dark'>('light')
      return <EclipseToggle resolvedMode={mode} minimalMode={false} t={t} onToggle={setMode} />
    }
    render(<Host />)
    const toggle = screen.getByRole('switch', { name: '日食明暗切换' })

    fireEvent.click(toggle)
    act(() => { stepRaf(250) })
    fireEvent.click(toggle)
    expect(getEclipseInFlightTarget()).toBe('light')
    act(() => { stepRaf(350) })
    fireEvent.click(toggle)
    expect(getEclipseInFlightTarget()).toBe('dark')

    act(() => { stepRaf(350 + 470) })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    act(() => { stepRaf(350 + 1400) })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(getEclipseVisualState().slide).toBe(1)
  })

  it('rapid click after totality reverses back to light on a stateful host', () => {
    function Host() {
      const [mode, setMode] = useState<'light' | 'dark'>('light')
      return <EclipseToggle resolvedMode={mode} minimalMode={false} t={t} onToggle={setMode} />
    }
    render(<Host />)
    const toggle = screen.getByRole('switch', { name: '日食明暗切换' })

    fireEvent.click(toggle)
    act(() => { stepRaf(100 + 600) })
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)
    expect(getEclipseInFlightTarget()).toBe('light')
    act(() => { stepRaf(100 + 700) })
    act(() => { stepRaf(100 + 1250) })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    act(() => { stepRaf(100 + 1900) })
    expect(document.getElementById(ECLIPSE_FX_LAYER_ID)).toBeNull()
    expect(getEclipseVisualState().slide).toBe(0)
  })
})
