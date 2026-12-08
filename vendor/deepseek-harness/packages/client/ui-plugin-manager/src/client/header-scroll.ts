/** Zero-reflow sticky & compact header state for the Plugins page using IntersectionObserver. */

/** Entry-owned measurement callbacks for the plugin page. */
export interface PluginHeaderLayoutFace {
  /** Create one element-ref lifecycle for each mounted page header. */
  createHeaderRef: () => (element: HTMLDivElement | null) => void
}

/** Scroll depth (px) at which the sticky bar collapses its intro and pulls tabs inline. */
const COMPACT_ENTER_PX = 56
/** Scroll depth (px) below which the compact bar expands back to its resting hero layout. */
const COMPACT_EXIT_PX = 8

/**
 * Attach zero-reflow sticky and compact header tracking to the plugin page bar.
 *
 * Uses two 1px sentinels and IntersectionObserver (with a passive rAF-coalesced
 * scroll fallback when IntersectionObserver is unavailable) so continuous
 * scrolling triggers zero cloneNode copies, zero getBoundingClientRect calls,
 * and zero inline width/height mutations while preserving hysteresis against
 * compact-height bounce.
 * @returns A ref callback that disposes its observers, sentinels, and listener on detachment.
 */
export function createPluginHeaderRef(): (element: HTMLDivElement | null) => void {
  let dispose: (() => void) | undefined
  return (element) => {
    dispose?.()
    dispose = element === null ? undefined : attach(element)
  }
}

function attach(bar: HTMLDivElement): () => void {
  const body = bar.parentElement
  if (body === null) return () => {}

  let disposed = false
  let scrolled = false
  let compact = false
  let lastPadding = ''

  const applyStates = (nextScrolled: boolean, nextCompact: boolean): void => {
    if (disposed) return
    if (scrolled !== nextScrolled) {
      scrolled = nextScrolled
      bar.toggleAttribute('data-scrolled', nextScrolled)
    }
    if (compact !== nextCompact) {
      compact = nextCompact
      bar.toggleAttribute('data-compact', nextCompact)
    }
  }

  const syncFromScrollTop = (top: number): void => {
    const nextScrolled = top > 0
    const nextCompact = compact ? top > COMPACT_EXIT_PX : top >= COMPACT_ENTER_PX
    applyStates(nextScrolled, nextCompact)
  }

  const syncPadding = (): void => {
    if (disposed) return
    const height = bar.offsetHeight
    const next = height > 0 ? `${Math.ceil(height) + 8}px` : ''
    if (next === lastPadding) return
    lastPadding = next
    if (next === '') body.style.removeProperty('--plugin-header-scroll-padding')
    else body.style.setProperty('--plugin-header-scroll-padding', next)
  }

  const makeSentinel = (kind: 'scrolled' | 'compact', topPx: number): HTMLDivElement => {
    const node = body.ownerDocument.createElement('div')
    node.setAttribute('data-plugin-scroll-sentinel', kind)
    node.setAttribute('aria-hidden', 'true')
    node.style.cssText = `position:absolute;top:${String(topPx)}px;left:0;width:1px;height:1px;pointer-events:none;`
    return node
  }

  const scrolledSentinel = makeSentinel('scrolled', 0)
  const compactSentinel = makeSentinel('compact', COMPACT_ENTER_PX)
  body.insertBefore(scrolledSentinel, bar)
  body.insertBefore(compactSentinel, bar)

  let intersection: IntersectionObserver | undefined
  if (typeof IntersectionObserver !== 'undefined') {
    intersection = new IntersectionObserver(
      (entries) => {
        let nextScrolled = scrolled
        let nextCompact = compact
        for (const entry of entries) {
          if (entry.target === scrolledSentinel) {
            nextScrolled = !entry.isIntersecting
            if (entry.isIntersecting) nextCompact = false
          } else if (entry.target === compactSentinel) {
            if (!entry.isIntersecting) {
              nextScrolled = true
              nextCompact = true
            }
          }
        }
        applyStates(nextScrolled, nextCompact)
      },
      { root: body, threshold: 0 },
    )
    intersection.observe(scrolledSentinel)
    intersection.observe(compactSentinel)
  }

  let rafId = 0
  const onScroll = (): void => {
    if (disposed || rafId !== 0) return
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        syncFromScrollTop(body.scrollTop)
      })
    } else {
      syncFromScrollTop(body.scrollTop)
    }
  }
  body.addEventListener('scroll', onScroll, { passive: true })

  let resize: ResizeObserver | undefined
  if (typeof ResizeObserver !== 'undefined') {
    resize = new ResizeObserver(syncPadding)
    resize.observe(bar)
  }

  syncPadding()
  syncFromScrollTop(body.scrollTop)

  return () => {
    disposed = true
    if (rafId !== 0 && typeof window !== 'undefined') window.cancelAnimationFrame(rafId)
    intersection?.disconnect()
    resize?.disconnect()
    body.removeEventListener('scroll', onScroll)
    scrolledSentinel.remove()
    compactSentinel.remove()
    bar.removeAttribute('data-scrolled')
    bar.removeAttribute('data-compact')
    body.style.removeProperty('--plugin-header-scroll-padding')
  }
}
