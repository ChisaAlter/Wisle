/** The content a reader sees, identified by elements, so a layout change can be measured against it afterwards. */

/** An element on screen and its distance from the scrollport's top edge. */
export interface HeldElement {
  readonly element: HTMLElement
  readonly top: number
  /** Key of a top-level row, which finds it again after it was unmounted and mounted anew. */
  readonly flowKey?: string | undefined
}

const SKIPPED_POSITIONS = new Set(['absolute', 'fixed', 'sticky'])

/** Boxes of an element's children in order, looking through `display: contents` wrappers. */
function* childBoxes(parent: Element): Generator<{ readonly element: HTMLElement; readonly rect: DOMRect }> {
  for (const element of parent.children) {
    if (!(element instanceof HTMLElement)) continue
    const rect = element.getBoundingClientRect()
    if (rect.height > 0) yield { element, rect }
    else if (element.childElementCount > 0 && getComputedStyle(element).display === 'contents') yield* childBoxes(element)
  }
}

/** Out-of-flow boxes move independently of the transcript around them. */
function followsFlow(element: HTMLElement): boolean {
  return !SKIPPED_POSITIONS.has(getComputedStyle(element).position)
}

/** Contents of a nested scroller move by its own scrolling. */
function scrollsInside(element: HTMLElement): boolean {
  const { overflowY } = getComputedStyle(element)
  return overflowY === 'auto' || overflowY === 'scroll'
}

/**
 * Record what the reader sees, most specific first: the deepest box at the top edge, the boxes containing it, then
 * the rows below it on screen. A change inside a long row therefore keeps the paragraph being read in place, and a
 * change that removes that paragraph still has a neighbour to hold on to.
 * @param rows - top-level transcript rows in order, without the spacers standing for unmounted ones.
 * @param viewport - scrollport box.
 * @returns the visible content, or an empty list when no row is on screen.
 */
export function visibleContent(rows: ArrayLike<Element>, viewport: DOMRect): HeldElement[] {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (rows[middle]!.getBoundingClientRect().bottom > viewport.top) high = middle
    else low = middle + 1
  }
  const path: HeldElement[] = []
  const below: HeldElement[] = []
  for (let index = low; index < rows.length; index++) {
    const row = rows[index]
    if (!(row instanceof HTMLElement)) continue
    const rect = row.getBoundingClientRect()
    if (rect.top >= viewport.bottom) break
    if (rect.height === 0 || rect.bottom <= viewport.top) continue
    const held: HeldElement = { element: row, top: rect.top - viewport.top, flowKey: row.dataset.chatFlowKey }
    if (path.length > 0) { below.push(held); continue }
    path.push(held)
    for (let current = held; current.top < 0 && !scrollsInside(current.element);) {
      let next: HeldElement | null = null
      for (const { element, rect: box } of childBoxes(current.element)) {
        if (box.bottom <= viewport.top || !followsFlow(element)) continue
        next = { element, top: box.top - viewport.top }
        break
      }
      if (next === null || next.top >= viewport.height) break
      path.push(next)
      current = next
    }
  }
  return [...path.reverse(), ...below]
}

/**
 * Measure how far a layout change moved what the reader was looking at.
 * @param held - content recorded before the change.
 * @param viewportTop - current screen position of the scrollport's top edge.
 * @param rows - rows currently mounted, for content that was mounted anew.
 * @returns displacement in CSS px, or null when none of the content is still laid out.
 */
export function displacementOf(
  held: readonly HeldElement[], viewportTop: number, rows: ArrayLike<Element>,
): number | null {
  for (const { element: seen, top, flowKey } of held) {
    const element = seen.isConnected || flowKey === undefined ? seen
      : Array.from(rows).find(row => row instanceof HTMLElement && row.dataset.chatFlowKey === flowKey)
    if (element === undefined || !element.isConnected || element.closest('[hidden]') !== null) continue
    const rect = element.getBoundingClientRect()
    if (rect.height > 0) return rect.top - viewportTop - top
  }
  return null
}
