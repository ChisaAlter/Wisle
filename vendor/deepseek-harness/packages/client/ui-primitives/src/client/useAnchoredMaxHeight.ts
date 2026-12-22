/**
 * Viewport-fit hook for bottom-anchored overlays (slash menu, popupSelect):
 * the element's bottom edge is laid out independent of its height, so it
 * grows upward and only the top edge can collide with the viewport — clamp
 * the design cap to the space between that edge and the viewport top.
 */
import { useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'
import { overlayTopMargin } from './overlay-top-margin.ts'

/**
 * Safe distance kept between the overlay and the viewport top edge (mirrors
 * the Menu portal margin); the frame's overlay inset widens it.
 */
const MARGIN = 12

/**
 * Clamp a bottom-anchored overlay's max-height to the viewport.
 * @param ref - the overlay element; a null current (overlay closed) skips measuring.
 * @param cap - design max-height in px (the clamp never exceeds it).
 * @param signal - re-measure trigger: pass the overlay's render state so anchor
 *   moves (composer growth) re-fit; resize/scroll re-fit while mounted.
 * @param margin - viewport top margin floor in px; the frame's overlay
 *   inset widens it. Callers under fixed chrome (the conversation header)
 *   raise it past their chrome's height.
 * @returns the max-height to apply inline, in px.
 */
export function useAnchoredMaxHeight(ref: RefObject<HTMLElement | null>, cap: number, signal: unknown, margin: number = MARGIN): number {
  const [maxHeight, setMaxHeight] = useState(cap)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const anchor = el.closest('[data-composer-overlay]')
    const content = anchor?.closest('[data-conversation-content]')
    const draft = anchor?.closest('[data-composer-card]')?.querySelector('[data-input-scroll]')
    const fit = () => {
      let space = el.getBoundingClientRect().bottom - overlayTopMargin(margin)
      if (anchor && content && draft) {
        // A split pane can leave no space above the card. Borrow only the
        // top of the draft, keeping its last line and toolbar reachable.
        const top = Math.max(overlayTopMargin(MARGIN), content.getBoundingClientRect().top + 8)
        const bottom = anchor.getBoundingClientRect().top - 4
        const shift = Math.max(0, Math.min(top + 144, draft.getBoundingClientRect().bottom - 28) - bottom)
        el.style.setProperty('--dsh-composer-menu-offset', `${shift}px`)
        space = bottom + shift - top
      }
      setMaxHeight(Math.min(cap, Math.max(0, space)))
    }
    fit()
    window.addEventListener('resize', fit)
    window.addEventListener('scroll', fit, true)
    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(fit)
      const targets = new Set<Element>([document.documentElement])
      if (el.parentElement !== null) targets.add(el.parentElement)
      if (el.offsetParent !== null) targets.add(el.offsetParent)
      const composerCard = el.closest('[data-composer-card]')
      if (composerCard !== null) targets.add(composerCard)
      if (content) targets.add(content)
      if (draft) targets.add(draft)
      for (const target of targets) ro.observe(target)
    }
    return () => {
      window.removeEventListener('resize', fit)
      window.removeEventListener('scroll', fit, true)
      ro?.disconnect()
    }
  }, [ref, cap, signal, margin])
  return maxHeight
}
