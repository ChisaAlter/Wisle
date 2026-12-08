// @vitest-environment jsdom
import { render, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useVirtualWindow, type VirtualWindowSlice } from '../src/client/rows/virtual-window.tsx'

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function mountWindow(opts: { count: number; itemSize: number; scrollTop: number; clientHeight: number; disabled?: boolean }) {
  const scroller = document.createElement('div')
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => opts.scrollTop })
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => opts.clientHeight })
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
})
