// @vitest-environment jsdom
import { render, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useVirtualWindow, type VirtualWindowSlice } from '../src/client/rows/virtual-window.tsx'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

function mountWindow(opts: { count: number; itemSize: number; scrollTop: number; clientHeight: number; scrollHeight?: number; disabled?: boolean }) {
  const scroller = document.createElement('div')
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => opts.scrollTop })
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => opts.clientHeight })
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => opts.scrollHeight ?? 0 })
  document.body.appendChild(scroller)

  let latest: VirtualWindowSlice | null = null
  function Probe(p: { count: number; itemSize: number; disabled?: boolean | undefined }) {
    latest = useVirtualWindow({
      count: p.count,
      itemSize: p.itemSize,
      scrollElement: scroller,
      ...(p.disabled !== undefined ? { disabled: p.disabled } : {}),
    })
    return null
  }
  const view = render(<Probe count={opts.count} itemSize={opts.itemSize} disabled={opts.disabled} />)
  return {
    scroller,
    slice: () => latest as VirtualWindowSlice,
    rerender: (next: { count: number; itemSize: number; disabled?: boolean | undefined }) => {
      act(() => {
        view.rerender(<Probe count={next.count} itemSize={next.itemSize} disabled={next.disabled} />)
      })
    },
  }
}

describe('useVirtualWindow', () => {
  it('bounds the opening render and remembers a mid-list slice when a collapsed rail reports zero', () => {
    let measure!: (height: number) => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: ResizeObserverCallback) {
        measure = height => notify([{ contentRect: { height } } as ResizeObserverEntry], this as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const opts = { count: 800, itemSize: 60, scrollTop: 6000, clientHeight: 0 }
    const h = mountWindow(opts)
    expect(h.slice().endIndex).toBe(24)
    act(() => { measure(360) })
    expect(h.slice()).toMatchObject({ startIndex: 94, endIndex: 112 })
    opts.scrollTop = 0
    act(() => { measure(0) })
    expect(h.slice()).toMatchObject({ startIndex: 94, endIndex: 112 })
    opts.scrollTop = 6000
    act(() => { measure(600) })
    expect(h.slice()).toMatchObject({ startIndex: 94, endIndex: 116 })
  })

  it('caps startIndex and paddingTop at count * itemSize when scrolling past the active list into archived rows', () => {
    const h = mountWindow({ count: 30, itemSize: 60, scrollTop: 2460, clientHeight: 600 })
    expect(h.slice()).toEqual({
      startIndex: 30,
      endIndex: 30,
      paddingTop: 1800,
      paddingBottom: 0,
      virtualized: true,
    })
  })

  it('computes bounded mid-list window and expands full range when disabled for drag', () => {
    const h = mountWindow({ count: 40, itemSize: 60, scrollTop: 600, clientHeight: 360 })
    const mid = h.slice()
    expect(mid.virtualized).toBe(true)
    expect(mid.startIndex).toBe(4)
    expect(mid.endIndex).toBe(22)
    expect(mid.paddingTop + (mid.endIndex - mid.startIndex) * 60 + mid.paddingBottom).toBe(40 * 60)

    h.rerender({ count: 40, itemSize: 60, disabled: true })
    expect(h.slice()).toEqual({
      startIndex: 0,
      endIndex: 40,
      paddingTop: 0,
      paddingBottom: 0,
      virtualized: false,
    })
  })

  it('clamps stale bottom scrollTop when count shrinks while collapsed or after bulk deletions', () => {
    let measure!: (height: number) => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: ResizeObserverCallback) {
        measure = height => notify([{ contentRect: { height } } as ResizeObserverEntry], this as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const opts = { count: 60, itemSize: 60, scrollTop: 3240, clientHeight: 360 }
    const h = mountWindow(opts)
    act(() => { measure(360) })
    expect(h.slice()).toMatchObject({ startIndex: 48, endIndex: 60, virtualized: true })

    // Collapse the rail (zero height keeps the last positive viewport height) then shrink count below old scrollTop.
    opts.clientHeight = 0
    opts.scrollTop = 0
    act(() => { measure(0) })
    h.rerender({ count: 28, itemSize: 60 })
    const collapsedShrunk = h.slice()
    expect(collapsedShrunk.virtualized).toBe(true)
    expect(collapsedShrunk.endIndex).toBe(28)
    expect(collapsedShrunk.startIndex).toBeLessThan(collapsedShrunk.endIndex)
    expect(collapsedShrunk).toMatchObject({ startIndex: 16, endIndex: 28, paddingTop: 960, paddingBottom: 0 })

    // Adding a row back must not resurrect the stale pre-shrink scrollTop.
    h.rerender({ count: 29, itemSize: 60 })
    expect(h.slice()).toMatchObject({ startIndex: 16, endIndex: 29, paddingBottom: 0 })
  })

  it('clamps on the same render during an expanded bulk shrink even while DOM scrollHeight still reflects pre-shrink height', () => {
    let measure!: (height: number) => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: ResizeObserverCallback) {
        measure = height => notify([{ contentRect: { height } } as ResizeObserverEntry], this as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    // Realistic expanded state at the bottom of a 52-row list (pre-commit scrollHeight includes chrome margin).
    const opts = { count: 52, itemSize: 60, scrollTop: 2392, clientHeight: 838, scrollHeight: 3230 }
    const h = mountWindow(opts)
    act(() => { measure(838) })
    expect(h.slice()).toMatchObject({ startIndex: 33, endIndex: 52, virtualized: true })

    // Bulk shrink 52 -> 28 in one commit before the DOM updates scrollHeight/scrollTop.
    h.rerender({ count: 28, itemSize: 60 })
    const after = h.slice()
    expect(after.virtualized).toBe(true)
    expect(after.endIndex).toBe(28)
    expect(after.startIndex).toBeLessThan(after.endIndex)
    // maxScrollTop = 28 * 60 - 838 = 842 -> visibleStart = 14, startIndex = 8, endIndex = 28.
    expect(after).toMatchObject({ startIndex: 8, endIndex: 28, paddingTop: 480, paddingBottom: 0 })
  })
})
