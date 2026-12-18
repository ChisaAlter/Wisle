/** Content-sized model collapse for the composer's two control groups. */

/**
 * Collapse the model text only when the expanded controls cannot share a line.
 * The model seat consumes the row's inherited display variables; wrapping remains
 * available when even the icon cannot fit.
 *
 * Mount, DOM mutations, and font loads coalesce into a single animation frame
 * so session-switch commits never trigger synchronous forced reflows; ResizeObserver
 * deliveries already run at the browser's post-layout phase and cancel any queued
 * frame to avoid redundant reads.
 * @param row - Composer control row with its leading and trailing groups.
 * @returns Disconnect the layout observers, font listener, and any queued frame.
 */
export function observeControlRow(row: HTMLElement): () => void {
  let disposed = false
  let frameId: number | null = null

  const cancelFrame = (): void => {
    if (frameId === null) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
    frameId = null
  }

  const measure = (): void => {
    cancelFrame()
    if (disposed || !row.isConnected) return
    // Always measure expanded demand, including text changed while collapsed,
    // without touching the attribute when the row is already expanded.
    const wasCompact = row.hasAttribute('data-model-compact')
    if (wasCompact) row.removeAttribute('data-model-compact')
    const style = getComputedStyle(row)
    const available = row.getBoundingClientRect().width
      - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0)
    const widths: number[] = []
    for (const child of row.children) {
      const width = child.getBoundingClientRect().width
      if (width > 0) widths.push(width)
    }
    const gap = parseFloat(style.columnGap) || 0
    const needed = widths.reduce((sum, width) => sum + width, 0)
      + Math.max(0, widths.length - 1) * gap
    if (needed > available) row.setAttribute('data-model-compact', '')
  }

  const scheduleMeasure = (): void => {
    if (disposed || frameId !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      measure()
      return
    }
    frameId = requestAnimationFrame(() => {
      frameId = null
      measure()
    })
  }

  const resize = new ResizeObserver(measure)
  resize.observe(row)
  for (const child of row.children) resize.observe(child)
  const mutation = new MutationObserver(scheduleMeasure)
  mutation.observe(row, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ['hidden'],
  })
  const fonts = document.fonts
  fonts.addEventListener('loadingdone', scheduleMeasure)
  // Schedule initial measurement on the next frame instead of forcing
  // synchronous layout during mount/session-switch commit.
  scheduleMeasure()
  return () => {
    disposed = true
    cancelFrame()
    resize.disconnect()
    mutation.disconnect()
    fonts.removeEventListener('loadingdone', scheduleMeasure)
  }
}
