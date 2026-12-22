/**
 * Zero-dependency fixed-row window virtualization hook and shared 60s minute clock
 * for the sidebar workspace/session browser.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'

const MINUTE_MS = 60_000
const MinuteClockContext = createContext<number | null>(null)

/**
 * Shared 60-second clock provider so every visible session row reads one stable
 * timestamp instead of calling `Date.now()` per render.
 */
export function MinuteClockProvider({ children }: { readonly children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(Date.now()) }, MINUTE_MS)
    return () => { window.clearInterval(timer) }
  }, [])
  return (
    <MinuteClockContext.Provider value={now}>
      {children}
    </MinuteClockContext.Provider>
  )
}

/** Read the shared minute-tick timestamp (falls back to current epoch if mounted standalone). */
export function useMinuteNow(): number {
  const value = useContext(MinuteClockContext)
  return value ?? Date.now()
}

export interface VirtualWindowOptions {
  /** Total item count in the list. */
  readonly count: number
  /** Nominal item pitch in px (row height + gap). */
  readonly itemSize: number
  /** Extra rows kept above and below the viewport. */
  readonly overscan?: number
  /** Minimum count before windowing activates; small lists keep natural flow. */
  readonly threshold?: number
  /** Scrolling host element (`null` or zero-height jsdom gracefully falls back). */
  readonly scrollElement: HTMLElement | null
  /** Temporarily render all rows (e.g. during active drag-and-drop or scroll-to-reveal). */
  readonly disabled?: boolean
}

export interface VirtualWindowSlice {
  /** Inclusive start index to render. */
  readonly startIndex: number
  /** Exclusive end index to render. */
  readonly endIndex: number
  /** Spacer height above the rendered window in px. */
  readonly paddingTop: number
  /** Spacer height below the rendered window in px. */
  readonly paddingBottom: number
  /** Whether virtualization is currently slicing the list. */
  readonly virtualized: boolean
}

/**
 * Coalesced rAF scroll/resize window slicer for long fixed-height sidebar lists.
 * Falls back transparently to the full range in jsdom (`clientHeight === 0`) and
 * below `threshold` so drag-and-drop and unit tests never lose offscreen items.
 */
export function useVirtualWindow({
  count,
  itemSize,
  overscan = 6,
  threshold = 24,
  scrollElement,
  disabled = false,
}: VirtualWindowOptions): VirtualWindowSlice {
  const active = !disabled && count > threshold && itemSize > 0
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0, collapsed: false })
  const [prevCount, setPrevCount] = useState(count)
  const effectiveHeight = viewport.height > 0 ? viewport.height : itemSize * Math.max(1, threshold - overscan)
  const maxScrollTop = Math.max(0, count * itemSize - effectiveHeight)
  const collapsed = viewport.collapsed
  // Before DOM commit, `scrollElement.scrollHeight` still reflects the pre-shrink list.
  // Detect trailing-region scrolling (e.g. archived rows below the active list) from the
  // pre-shrink list bound so an expanded-state bulk shrink still clamps on the same render.
  // Geometry is never read synchronously from the DOM during render; `viewport` is updated
  // exclusively from `ResizeObserver` / rAF scroll callbacks.
  const inTrailingRegion = !collapsed && viewport.scrollTop >= prevCount * itemSize
  const countShrank = count < prevCount
  let effectiveScrollTop = viewport.scrollTop

  if (count !== prevCount) {
    setPrevCount(count)
    if (countShrank && !inTrailingRegion && viewport.scrollTop > maxScrollTop) {
      const clamped = maxScrollTop
      effectiveScrollTop = clamped
      if (clamped !== viewport.scrollTop) {
        setViewport(prev => (prev.scrollTop === clamped ? prev : { ...prev, scrollTop: clamped }))
      }
    }
  } else if (collapsed && viewport.scrollTop > maxScrollTop) {
    effectiveScrollTop = maxScrollTop
  }

  useEffect(() => {
    if (!active || scrollElement === null) return
    let rafId: number | null = null
    const read = (height: number): void => {
      // A hidden rail reports zero for *both* metrics. Keep the last real
      // slice instead of mounting the whole workspace during collapse.
      if (height <= 0) {
        setViewport(prev => (prev.collapsed ? prev : { ...prev, collapsed: true }))
        return
      }
      const scrollTop = scrollElement.scrollTop
      setViewport(prev => (
        prev.scrollTop === scrollTop && prev.height === height && !prev.collapsed
          ? prev
          : { scrollTop, height, collapsed: false }
      ))
    }
    const schedule = (): void => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        read(scrollElement.clientHeight)
      })
    }
    scrollElement.addEventListener('scroll', schedule, { passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(([entry]) => { if (entry) read(entry.contentRect.height || scrollElement.clientHeight) })
      observer.observe(scrollElement)
    } else read(scrollElement.clientHeight)
    return () => {
      scrollElement.removeEventListener('scroll', schedule)
      observer?.disconnect()
      if (rafId !== null) cancelAnimationFrame(rafId)
    }
  }, [active, scrollElement])

  if (!active || (viewport.height <= 0 && typeof ResizeObserver === 'undefined')) {
    return {
      startIndex: 0,
      endIndex: count,
      paddingTop: 0,
      paddingBottom: 0,
      virtualized: false,
    }
  }

  const visibleStart = Math.floor(effectiveScrollTop / itemSize)
  const visibleCount = viewport.height > 0 ? Math.ceil(viewport.height / itemSize) : Math.max(1, threshold - overscan)
  const startIndex = Math.min(count, Math.max(0, visibleStart - overscan))
  const endIndex = Math.min(count, Math.max(startIndex, visibleStart + visibleCount + overscan))

  return {
    startIndex,
    endIndex,
    paddingTop: startIndex * itemSize,
    paddingBottom: Math.max(0, (count - endIndex) * itemSize),
    virtualized: true,
  }
}
