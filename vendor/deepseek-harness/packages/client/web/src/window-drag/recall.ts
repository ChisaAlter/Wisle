/**
 * Window drag recollection for the macOS desktop shell. Electron rebuilds the
 * window's `-webkit-app-region` rects only when a style pass changes a computed
 * app-region value (electron#32341), and Blink skips hidden boxes when it collects
 * them, so a chrome row that appears, moves, or disappears without such a change
 * leaves the native window holding the previous geometry: a press inside the row
 * drags from where it used to be, and a row that slid under the pointer keeps its
 * controls unreachable or its blank runs undraggable. This module owns the one
 * watcher that closes that gap, so no chrome row has to know the trap.
 *
 * A row's viewport box is the measurement: every row in this composition shows and
 * hides by mounting, unmounting, or moving, so a changed box is the signal. The
 * watcher starts on a DOM change that touches a marked row — inside it, on it, on
 * an ancestor that holds one, on a container it lives in, or adding or removing one
 * — on a marked row's box resizing, or on a transition or animation starting on an
 * element that holds one, and then measures every marked row once per frame for as
 * long as any box keeps changing. Each frame that changed sets the recall mark, and
 * the frame that finds the same geometry clears it and stops once the short grace
 * window below has passed: that clear is the collection the steady state comes from.
 * @module @deepseek-ai/dsh-client-web/src/window-drag/recall
 */
import { DRAG_MARK, RECALL_MARK } from './regions.ts'

/** The selector of elements whose geometry affects the window drag surface. */
const ROW_SELECTOR = `[${DRAG_MARK}], [data-dshd-caption="band"], [data-window-drag-controls]`
const DESKTOP_TABS_STRIP_ATTR = 'data-desktop-tabs-strip'
const DESKTOP_TABS_CHILD_SELECTOR = '[role="tab"], [data-dsh-session-tab-new], [data-dsh-session-tabs-overflow]'

/**
 * High-churn conversation and composer subtrees that never contain window drag
 * rows. Skipping mutations inside them in O(1) avoids DOM scans during AI
 * streaming and typing.
 */
const IGNORED_SUBTREE_SELECTOR = '[data-chat-flow], [data-conversation-scroll], [data-composer-seat]'

/** Attributes whose write can turn an element into or out of a marked drag row. */
const ROW_MARK_ATTRIBUTES = new Set([DRAG_MARK, 'data-dshd-caption', 'data-window-drag-controls'])

/** State-only attributes that never move window drag boxes. */
const IGNORED_STATE_ATTRIBUTES = new Set([
  'data-conversation-session',
  'data-selected',
  'aria-selected',
  'aria-current',
  'aria-expanded',
  'aria-pressed',
  'aria-disabled',
  'aria-label',
  'title',
  'data-active',
  'data-composer-composing',
  'data-rightbar-shown',
  'data-terminal-open',
  'data-entering',
  'data-has-chat-flow',
])

/**
 * Quiet frames a report tolerates before the loop stops again. A CSS transition's
 * first frame still reports the box's from-value, so a report that arrives before
 * the surface starts moving must not end the loop on its first unchanged sample.
 */
const GRACE_FRAMES = 2

/** The event types that mark a box starting or finishing a transition or animation. */
const MOTION_EVENTS = ['transitionstart', 'transitionend', 'animationstart', 'animationend'] as const

/** How the shell installs the one window drag watcher. */
export interface WindowDragRecallOptions {
  /** Document whose marked rows are watched. */
  readonly document: Document
  /**
   * Schedules one frame callback and returns its canceller. The callback runs
   * asynchronously, as `requestAnimationFrame` does.
   */
  readonly scheduleFrame?: (frame: () => void) => () => void
  /**
   * Watches one row's border box and calls `changed` whenever it resizes, returning
   * a disposer. Defaults to a `ResizeObserver`; a document without one watches no
   * boxes and relies on the DOM changes alone.
   */
  readonly watchBox?: (row: Element, changed: () => void) => () => void
}

/**
 * Watch the window's marked drag rows and caption controls and pulse the recall
 * mark whenever their geometry can have moved. Installs nothing outside
 * integrated desktop shells (no `data-platform`, or `data-windows-titlebar`
 * where a dedicated native bar owns dragging).
 * @param options - the document to watch and the two scheduling seams.
 * @returns a disposer that stops watching, drops any pending frame, and clears the mark.
 */
export function installWindowDragRecall(options: WindowDragRecallOptions): () => void {
  const doc = options.document
  const platform = doc.documentElement.dataset.platform
  if (!platform || doc.documentElement.hasAttribute('data-windows-titlebar')) return () => {}
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame
  const watchBox = options.watchBox ?? defaultWatchBox
  /** The last frame's measurement per row, the baseline a change is read against. */
  let geometry = new Map<Element, string>()
  /** One box watcher per row currently rendered. */
  const boxes = new Map<Element, () => void>()
  let rows: readonly Element[] = []
  let membershipChanged = true
  let scheduled = false
  let disposed = false
  let cancelPending: (() => void) | undefined
  /** Quiet frames left before the loop may stop; refreshed by every report. */
  let grace = 0
  let recallMarked = doc.body.hasAttribute(RECALL_MARK)

  /**
   * Measure every marked row and pulse when any box differs from the last frame's.
   * Runs once per frame while the surface keeps moving.
   */
  const measure = (): void => {
    // Clearing first is part of the pulse, and the clear must be flushed before the
    // measurement below reads it: one style pass between the two writes is what makes
    // Electron observe a computed app-region value that changed back. Reordering these
    // two statements silently drops the pulse.
    if (recallMarked) {
      doc.body.removeAttribute(RECALL_MARK)
      recallMarked = false
    }
    if (membershipChanged) {
      membershipChanged = false
      rows = Array.from(doc.querySelectorAll(ROW_SELECTOR))
      watchBoxes(rows)
    }
    const next = new Map(rows.map(row => [row, readBox(row)] as const))
    const moved = rows.length !== geometry.size
      || rows.some(row => geometry.get(row) !== next.get(row))
    geometry = next
    if (moved) {
      doc.body.setAttribute(RECALL_MARK, '')
      recallMarked = true
      grace = 0
      schedule()
      return
    }
    if (grace === 0) return
    grace -= 1
    schedule()
  }

  /** Report that the surface may be moving, opening the grace window again. */
  const arm = (): void => {
    grace = GRACE_FRAMES
    schedule()
  }

  /** Schedule a single quiet verification frame for text-only updates inside a chrome row. */
  const armOnce = (): void => {
    schedule()
  }

  /** Schedule one frame, keeping at most one pending. */
  const schedule = (): void => {
    if (scheduled) return
    scheduled = true
    cancelPending = scheduleFrame(() => {
      scheduled = false
      cancelPending = undefined
      // A seam that cannot cancel has already handed the frame over; a disposed
      // watcher must not measure, mark, or re-arm from it.
      if (disposed) return
      measure()
    })
  }

  /** Keep one box watcher per live row, re-watching when its frame moves or unmounts. */
  const watchBoxes = (rows: readonly Element[]): void => {
    let changed = false
    for (const [row, dispose] of boxes) {
      if (rows.includes(row)) continue
      dispose()
      boxes.delete(row)
      changed = true
    }
    for (const row of rows) {
      if (boxes.has(row)) continue
      boxes.set(row, watchBox(row, arm))
      changed = true
    }
    if (changed) {
      rowTextObserver.disconnect()
      for (const row of boxes.keys()) {
        rowTextObserver.observe(row, { subtree: true, characterData: true })
      }
    }
  }

  /**
   * Whether a motion event can be moving a marked row: the transitioning element is
   * one, holds one, or lives inside one.
   * @param target - the event target to classify.
   * @returns true when the drag surface has to be re-measured.
   */
  const movesRows = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false
    if (target.closest(IGNORED_SUBTREE_SELECTOR) !== null) return false
    if (target.closest(ROW_SELECTOR) !== null) return true
    for (const row of geometry.keys()) if (target.contains(row)) return true
    return geometry.size === 0 && target.querySelector(ROW_SELECTOR) !== null
  }

  /** Re-arm for a transition or animation that can be sliding a marked row. */
  const onMotion = (event: Event): void => {
    if (movesRows(event.target)) arm()
  }

  /** Re-arm when the horizontal session tab strip scrolls without resizing its outer frame. */
  const onScroll = (event: Event): void => {
    if (event.target instanceof Element && event.target.closest(`[${DESKTOP_TABS_STRIP_ATTR}]`) !== null) {
      arm()
    }
  }

  // Only watch characterData inside live marked chrome rows (typically 1-4 nodes),
  // never across doc.body, so streamed tokens and editor keystrokes generate no records.
  const rowTextObserver = new MutationObserver(() => {
    armOnce()
  })

  const observer = new MutationObserver((records) => {
    // Animation, text and box changes only need the handful of existing
    // caption rectangles, not a fresh query through the entire transcript.
    let moved = false
    for (const record of records) {
      if (!touchesRows(record, geometry.keys())) continue
      moved = true
      if (record.type === 'childList' || ROW_MARK_ATTRIBUTES.has(record.attributeName ?? '')) {
        membershipChanged = true
        break
      }
    }
    if (moved) arm()
  })
  observer.observe(doc.body, { subtree: true, childList: true, attributes: true })
  for (const type of MOTION_EVENTS) doc.addEventListener(type, onMotion, true)
  doc.addEventListener('scroll', onScroll, true)
  // The first frame collects the surface as it stands today.
  arm()

  return () => {
    disposed = true
    observer.disconnect()
    rowTextObserver.disconnect()
    for (const type of MOTION_EVENTS) doc.removeEventListener(type, onMotion, true)
    doc.removeEventListener('scroll', onScroll, true)
    if (cancelPending !== undefined) cancelPending()
    for (const dispose of boxes.values()) dispose()
    boxes.clear()
    rows = []
    geometry.clear()
    doc.body.removeAttribute(RECALL_MARK)
  }
}

/** The box a row owns this frame, in viewport pixels. */
function readBox(row: Element): string {
  const rect = row.getBoundingClientRect()
  const base = `${rect.x},${rect.y},${rect.width},${rect.height}`
  if (!row.hasAttribute(DESKTOP_TABS_STRIP_ATTR)) return base
  const tablist = row.querySelector('[role="tablist"]')
  const scrollLeft = tablist ? tablist.scrollLeft : 0
  const childBoxes = Array.from(row.querySelectorAll(DESKTOP_TABS_CHILD_SELECTOR), (child) => {
    const r = child.getBoundingClientRect()
    return `${r.x},${r.y},${r.width},${r.height}`
  }).join(';')
  return `${base}|${scrollLeft}|${childBoxes}`
}

/**
 * Whether one DOM change can have moved the drag surface: a child list change in a
 * container that holds a marked row, or an attribute or text change that lands on a
 * marked row, inside one, or on an element holding one (a panel's open flag, a
 * column's width). A child list change in a container without a marked row is left
 * alone — a row whose box grows because its content did is a resize, which the box
 * watcher reports — and so is a mounted overlay, whose own app-region value is a
 * change of its own.
 * @param record - the mutation record to classify.
 * @param rows - the rows the last frame measured.
 * @returns true when the drag surface has to be re-measured.
 */
function touchesRows(record: MutationRecord, rows: Iterable<Element>): boolean {
  // The pulse writes its own mark on the body; that write is not a movement, and
  // treating it as one would re-arm the watcher from its own output every frame.
  if (record.attributeName === RECALL_MARK) return false
  if (record.attributeName !== null && IGNORED_STATE_ATTRIBUTES.has(record.attributeName)) return false
  const target = record.target instanceof Element ? record.target : record.target.parentElement
  /* v8 ignore next -- the observer watches body's subtree, so a text target always has a parent element. */
  if (target === null) return false
  if (target.closest(IGNORED_SUBTREE_SELECTOR) !== null) return false
  if (record.type === 'childList') {
    for (let i = 0; i < record.addedNodes.length; i += 1) {
      const node = record.addedNodes[i]
      if (node instanceof Element && (node.matches(ROW_SELECTOR) || node.querySelector(ROW_SELECTOR) !== null)) {
        return true
      }
    }
    for (let i = 0; i < record.removedNodes.length; i += 1) {
      const node = record.removedNodes[i]
      if (!(node instanceof Element)) continue
      if (node.matches(ROW_SELECTOR)) return true
      for (const row of rows) if (node.contains(row)) return true
    }
    // A plain sibling inserted or removed beside a marked row shifts that row without
    // resizing it, so the box watcher never reports it. Only the container a row lives
    // in can move it, which keeps streamed appends outside the surface out of here.
    if (target.closest(`[${DESKTOP_TABS_STRIP_ATTR}]`) !== null) return true
    for (const row of rows) if (target.contains(row)) return true
    return false
  }
  if (record.attributeName !== null && ROW_MARK_ATTRIBUTES.has(record.attributeName)) return true
  if (target.closest(ROW_SELECTOR) !== null) return true
  for (const row of rows) if (target.contains(row)) return true
  return false
}

/** Delay after rAF before measuring drag boxes, clearing multi-frame switch/settle windows. */
const DEFAULT_MEASURE_DELAY_MS = 250

/**
 * Schedule one measurement after the next animation frame commits, deferred
 * past the switch/settle window so `getBoundingClientRect` never forces
 * synchronous layout during session switches while still refreshing drag rects
 * promptly after window or sidebar resizes.
 */
function defaultScheduleFrame(frame: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const handle = requestAnimationFrame(() => {
    timer = setTimeout(() => {
      timer = undefined
      frame()
    }, DEFAULT_MEASURE_DELAY_MS)
  })
  return () => {
    cancelAnimationFrame(handle)
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
}

/** Watch one row's border box where the document has a `ResizeObserver`. */
function defaultWatchBox(row: Element, changed: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {}
  const observer = new ResizeObserver(changed)
  observer.observe(row)
  return () => { observer.disconnect() }
}
