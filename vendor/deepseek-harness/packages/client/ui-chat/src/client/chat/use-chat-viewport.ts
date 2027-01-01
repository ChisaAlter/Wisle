/** Turn-aware DOM scrolling and geometry, without history-loading or follow policy. */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ChatScrollPosition } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { createFlowMotion, type InputFoldBox, type InputFoldDriver } from './flow-motion.ts'
import { displacementOf, visibleContent, type HeldElement } from './reading-hold.ts'
import { scrollMetrics, ScrollFollow, type ViewportMetrics } from './use-scroll-follow.ts'
export type { ViewportMetrics } from './use-scroll-follow.ts'

/** Fenwick-tree virtualizer connected by ChatView; it chooses rows and never moves the scroller. */
export interface VirtualViewportBridge {
  /** The scroller moved, by the reader or by this viewport. */
  readonly onScroll?: (fromReader: boolean) => void
  /** Layout settled; zero sizes mean unchanged. */
  readonly onLayout?: (viewportHeight: number, columnWidth: number) => void
  /** A commit's layout is ready to read. @returns whether the commit only changed which rows are mounted. */
  readonly onCommit?: () => boolean
  /** Commit rows for any part of the viewport that has none, before returning. */
  readonly cover?: () => void
  /** Whether a fold batch is closing mounted rows in this commit, before FlowMotion's effect starts. */
  readonly isFolding?: () => boolean
  readonly revealTurn?: (turn: number, preferAnchorKey?: string) => number | null
  readonly revealKey?: (key: string, alignTo?: 'top' | 'center') => number | null
  readonly turnAtOffset?: (offset: number) => number | null
}

/** A mounted row's laid-out size. */
export interface MeasuredRow {
  readonly flowKey: string
  readonly height: number
  /** Margin above the row, or null below the top spacer, which supplies that margin instead. */
  readonly gap: number | null
}

/** Scroll geometry attributed against the last acknowledged position. */
export interface ViewportScroll {
  readonly metrics: ViewportMetrics
  readonly movedByReader: boolean
}

/** Actual clamped scroll result, including any known semantic anchor and turn. */
export interface ViewportLanding {
  readonly metrics: ViewportMetrics
  readonly position: ChatScrollPosition | null
  readonly turn: number | null
}

interface ViewportEvents {
  scroll: (event: ViewportScroll) => void
  scrollEnd: (outer: boolean) => void
  resize: () => void
  /** Mounted rows were measured without a structural resize. */
  measured?: () => void
  /** The outgoing Session's rows are about to leave the shared scrollport. */
  beforeLeave?: () => void
  interact: () => void
  /** Any reading gesture, before paging ownership is consulted. */
  intent?: () => void
  /** Commit outgoing reading memory while the scrollport and rows remain attached. */
  beforeDetach?: () => void
  /** Recheck a prepared history page after an input or transition settles. */
  history?: () => void
}

interface ViewportElements {
  readonly list: HTMLElement
  readonly column: HTMLElement
  readonly scroller: HTMLElement
  readonly composer: HTMLElement | null
  /** Room below closing rows, retained until scrolling or content growth makes it unnecessary. */
  readonly spacer: HTMLElement | null
}

function flowRoot(column: HTMLElement): Element {
  return column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? column
}

/** Top-level flow rows excluding optional leading/trailing virtual spacers, O(1) fast path when none exist. */
function flowRows(column: HTMLElement): HTMLCollection | Element[] {
  const flow = flowRoot(column)
  const children = flow.children
  if (children.length === 0) return children
  const hasTop = children[0]!.hasAttribute('data-chat-virtual-spacer')
  const hasBottom = children[children.length - 1]!.hasAttribute('data-chat-virtual-spacer')
  if (!hasTop && !hasBottom) return children
  const rows: Element[] = []
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    if (!child.hasAttribute('data-chat-virtual-spacer')) rows.push(child)
  }
  return rows
}

/** Find the last mounted row box at the reading line in O(log n) without copying HTMLCollection. */
function atReadingLine(parent: Element, line: number): Element | null {
  const rows = parent.children
  let low = 0
  let high = rows.length
  while (low < high && rows[low]!.hasAttribute('data-chat-virtual-spacer')) low++
  while (high > low && rows[high - 1]!.hasAttribute('data-chat-virtual-spacer')) high--
  const first = low
  while (low < high) {
    const middle = (low + high) >>> 1
    if (rows[middle]!.getBoundingClientRect().top > line) high = middle
    else low = middle + 1
  }
  return low > first ? rows.item(low - 1) : null
}

function rowTurn(row: HTMLElement): number | undefined {
  const value = row.dataset.chatTurn
  if (value === undefined) return undefined
  const turn = Number(value)
  return Number.isSafeInteger(turn) ? turn : undefined
}

/** Reading policy that fold batches consult and report tail landings to. */
export interface FoldReader {
  /** Follow intent at batch start selects the tail landing; tail landings commit it. */
  readonly follow: ScrollFollow
  /** @param landing - the actual geometry after a batch landed at the tail. */
  readonly landedAtTail: (landing: ViewportLanding) => void
  /** @returns whether reader movement awaits sampling; until then follow intent is undecided. */
  readonly pending: () => boolean
}

/** A top-level row a closing shrink may keep still, measured before the rows close. */
interface ShrinkAnchor {
  readonly element: HTMLElement
  /** Distance from the row's top to the end of the content last painted. */
  readonly fromEnd: number
}

/** Layout measured at the first instant hide of a commit; only the size observation of that frame uses it. */
interface ClosingLayout {
  /** The first visible row, then the rows above it within one scrollport. */
  readonly rows: readonly ShrinkAnchor[]
  /** Content height without fold room when the rows were measured. */
  readonly content: number
}

interface PagingPosition {
  readonly row: HTMLElement
  readonly position: ChatScrollPosition
  readonly group: { readonly body: HTMLElement; readonly content: HTMLElement; readonly top: number } | null
}

/** A held element that can also be found inside its owning row after React mounts a replacement subtree. */
interface ScreenHold extends HeldElement {
  readonly ownerFlowKey?: string
  readonly path?: readonly number[]
}

/** Inline overflow-anchor ownership shared by every viewport attached to one scrollport. */
interface OverflowAnchorGroup {
  readonly baseline: string
  readonly owners: Set<ChatViewport>
}

function childIndex(parent: HTMLElement, child: HTMLElement): number {
  for (let index = 0; index < parent.children.length; index++) {
    if (parent.children[index] === child) return index
  }
  return -1
}

/** Attach the owning row's key and child-index path to an inner element without a row key of its own. */
function describeScreenHold(item: HeldElement): ScreenHold {
  if (item.flowKey !== undefined) return item
  const owner = item.element.closest<HTMLElement>('[data-chat-flow-key]')
  const ownerFlowKey = owner?.dataset.chatFlowKey
  if (owner === null || ownerFlowKey === undefined) return item
  const indices: number[] = []
  let node: HTMLElement = item.element
  while (node !== owner) {
    const parent = node.parentElement
    if (parent === null) return item
    const index = childIndex(parent, node)
    if (index < 0) return item
    indices.push(index)
    node = parent
  }
  indices.reverse()
  return { ...item, ownerFlowKey, path: indices }
}

function findRowByKey(rows: Iterable<Element>, flowKey: string): HTMLElement | undefined {
  for (const row of rows) {
    if (row instanceof HTMLElement && row.dataset.chatFlowKey === flowKey) return row
  }
  return undefined
}

/**
 * Resolve a held element that is still mounted and visible, or its replacement at the same child-index path
 * inside the owning row, falling back to the row carrying `flowKey` when that path no longer matches.
 * @param item - recorded held element.
 * @param rows - currently mounted top-level rows.
 * @returns the mounted, non-hidden element to measure, or undefined when none matches.
 */
function liveScreenElement(item: ScreenHold, rows: Iterable<Element>): HTMLElement | undefined {
  const { element, flowKey, ownerFlowKey, path } = item
  if (element.isConnected && element.closest('[hidden]') === null) return element
  if (ownerFlowKey !== undefined && path !== undefined) {
    const owner = findRowByKey(rows, ownerFlowKey)
    if (owner !== undefined) {
      let current: Element = owner
      let matched = true
      for (const index of path) {
        const next: Element | undefined = current.children[index]
        if (next === undefined) {
          matched = false
          break
        }
        current = next
      }
      if (matched && current instanceof HTMLElement && current.tagName === element.tagName
        && current.isConnected && current.closest('[hidden]') === null) {
        return current
      }
    }
  }
  if (flowKey !== undefined) return findRowByKey(rows, flowKey)
  return undefined
}

const READING_INTENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforematch'] as const
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

/** Owns one Chat scrollport's DOM operations, event listeners, and size observer. */
export class ChatViewport {
  private static readonly overflowAnchors = new WeakMap<HTMLElement, OverflowAnchorGroup>()
  private elements: ViewportElements | null = null
  private observer: ResizeObserver | null = null
  private leadRow: Element | null = null
  private readonly heldLeadRows: HTMLElement[] = []
  private readonly observedVirtualBlocks = new Set<HTMLElement>()
  private virtualizer: VirtualViewportBridge | null = null
  private events: ViewportEvents | null = null
  private focused: HTMLElement | null = null
  private turns: ReturnType<ChatSnapshot['navigation']['items']> = []
  /** Last position the reading policy accepted; a scroller elsewhere was moved by the reader. */
  private observation: { top: number; landing: ViewportLanding | null } = { top: 0, landing: null }
  /** Scroller position at the last scroll delivery, write, or layout; a difference from it is not attributed yet. */
  private top = 0
  /** What was on screen before the commit in progress. */
  private beforeCommit: readonly ScreenHold[] | null = null
  /**
   * Content a commit could not keep still because it left those rows unmounted. A reader can leave the tail after a
   * render already chose the rows there; the slice that commit then asks for brings the content back.
   */
  private displaced: readonly ScreenHold[] | null = null
  /** What is on screen while the browser does not anchor it, with the scroller position it was read at. */
  private onScreen: { readonly content: readonly ScreenHold[]; readonly top: number } | null = null
  /** Whether this viewport holds a non-tail reading position itself until tail follow resumes. */
  private manualAnchor = false
  /** Scrollport whose shared overflow-anchor group currently includes this viewport. */
  private anchorScroller: HTMLElement | null = null
  private paging: PagingPosition | null = null
  private historyPrepend: PagingPosition | null = null
  private reader: FoldReader | null = null
  private historyEdge: HTMLElement | null = null
  private historyHeight = 0
  /** True while this viewport's resident slot is the active visible session. */
  private active = true
  /** Whether the current Session still waits for its first layout on a shared host. */
  private pendingInitialLayout = false
  private historyScrolling = new Set<EventTarget>()
  private readerIntent = false
  private readerIntentFrame: number | null = null
  /** An input gesture may have moved the scroller before event delivery. */
  get hasReaderIntent(): boolean { return this.readerIntent }
  private historyPointer = false
  private historyTouch = false
  /** Rows measured before an instant close; see {@link ChatViewport.keepAboveClosing}. */
  private closing: ClosingLayout | null = null
  /** Discards a closing measurement that no size observation consumed by the end of its frame. */
  private closingFrame: number | null = null
  /** Content height without fold room at the latest size observation: the content that frame painted. */
  private settledContent = 0
  /** The pending or running fold batch lands at the tail. */
  private tailRequested = false
  /** The tail request came from the reader's own input rather than from a content change. */
  private tailInput = false
  /** Switches the running batch to a tail landing; null while no batch runs. */
  private retarget: (() => void) | null = null
  /** Transition state and row callbacks owned by this viewport's attachment. */
  readonly motion = createFlowMotion(
    () => this.foldDriver(),
    () => { this.syncOverflowAnchor() },
    (element) => { this.measureClosing(element) },
  )

  /**
   * Bind to the containing scrollport and observe content and viewport sizes.
   * @param list - Chat root inside an optional shared conversation scrollport.
   * @param column - ordered outer Node/Group boxes; its size changes invalidate cached landings.
   */
  attach(list: HTMLElement, column: HTMLElement): void {
    this.detach()
    const scroller = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const composer = scroller.querySelector<HTMLElement>('[data-composer-seat]')
      ?? scroller.parentElement?.querySelector<HTMLElement>('[data-composer-seat]')
      ?? null
    const spacer = list.querySelector<HTMLElement>('[data-chat-turn-spacer]')
    const elements = { list, column, scroller, composer, spacer }
    this.elements = elements
    this.syncOverflowAnchor()
    if (spacer !== null) spacer.style.height = ''
    this.pendingInitialLayout = typeof ResizeObserver !== 'undefined' && scroller !== list
    scroller.addEventListener('scroll', this.onHistoryScroll, { passive: true, capture: true })
    scroller.addEventListener('pointerdown', this.onHistoryPointerDown, { passive: true, capture: true })
    scroller.addEventListener('touchstart', this.onHistoryTouch, { passive: true, capture: true })
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'transitionend', 'transitioncancel']) {
      scroller.ownerDocument.addEventListener(type, this.onHistoryRelease, true)
    }
    scroller.addEventListener('scroll', this.onScroll, { passive: true })
    scroller.addEventListener('focusin', this.onFocusIn, { passive: true })
    scroller.addEventListener('scrollend', this.onScrollEnd, { passive: true, capture: true })
    for (const type of READING_INTENTS) scroller.addEventListener(type, this.onIntent, { passive: true, capture: true })
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver((entries) => {
        if (this.elements !== elements || !this.active) return
        // Read while layout is still clean, before this callback writes room or scroll positions. Those writes
        // leave the content height unchanged, so it is also the content this frame paints.
        let nextViewportHeight = 0
        let nextColumnWidth = 0
        let structural = entries.length === 0
        for (const entry of entries) {
          if (entry.target instanceof HTMLElement && this.observedVirtualBlocks.has(entry.target)) continue
          structural = true
          if (entry.target === elements.scroller) {
            const h = entry.contentRect.height > 0 ? entry.contentRect.height : elements.scroller.clientHeight
            this.historyHeight = h
            nextViewportHeight = h
          } else if (entry.target === elements.column) nextColumnWidth = entry.contentRect.width
        }
        this.settleLayout()
        this.virtualizer?.onLayout?.(nextViewportHeight, nextColumnWidth)
        if (!structural) {
          // A reply can restore the column's last reported height after a slice shrank. Only its blocks
          // report a resize, even though the floor moved since the last commit.
          this.followMeasuredTail()
          this.events?.measured?.()
          this.virtualizer?.cover?.()
          this.recordOnScreen()
          return
        }
        this.pendingInitialLayout = false
        if (this.historyHeight === 0) this.historyHeight = elements.scroller.clientHeight
        this.settledContent = elements.scroller.scrollHeight - this.spacerHeight()
        this.keepAboveClosing()
        this.reclaimBelow()
        this.invalidate()
        this.pruneHistoryScrolling()
        this.events?.resize()
        this.virtualizer?.cover?.()
        this.recordOnScreen()
      })
      this.observer.observe(column)
      // Composer reserve changes the list's padding, not the column or outer scrollport.
      if (list !== scroller) this.observer.observe(list, { box: 'border-box' })
      this.observer.observe(scroller)
      if (composer !== null) this.observer.observe(composer)
    }
  }

  /** Commit outgoing reading memory before disconnecting DOM resources and clearing observations. */
  detach(): void {
    if (this.elements !== null) this.events?.beforeDetach?.()
    this.historyPrepend = null
    this.stopPreserving()
    this.manualAnchor = false
    this.motion.clear()
    this.releaseOverflowAnchor()
    this.dropClosing()
    const scroller = this.elements?.scroller
    scroller?.removeEventListener('scroll', this.onHistoryScroll, true)
    scroller?.removeEventListener('pointerdown', this.onHistoryPointerDown, true)
    scroller?.removeEventListener('touchstart', this.onHistoryTouch, true)
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'transitionend', 'transitioncancel']) {
      scroller?.ownerDocument.removeEventListener(type, this.onHistoryRelease, true)
    }
    this.historyHeight = 0
    this.pendingInitialLayout = false
    this.beforeCommit = null
    this.displaced = null
    this.onScreen = null
    this.historyScrolling.clear()
    this.clearReaderIntent()
    this.historyPointer = false
    this.historyTouch = false
    this.elements?.scroller.removeEventListener('scroll', this.onScroll)
    this.elements?.scroller.removeEventListener('focusin', this.onFocusIn)
    this.focused = null
    this.elements?.scroller.removeEventListener('scrollend', this.onScrollEnd, true)
    for (const type of READING_INTENTS) this.elements?.scroller.removeEventListener(type, this.onIntent, true)
    this.observer?.disconnect()
    this.observer = null
    this.observedVirtualBlocks.clear()
    this.leadRow = null
    this.elements = null
    this.events = null
    this.tailRequested = false
    this.tailInput = false
    this.retarget = null
    this.turns = []
    this.acknowledgeTop(0)
  }

  /**
   * Connect business policy without changing DOM listener ownership.
   * @param events - business handlers for scroll and layout changes.
   * @returns a disposer that disconnects only these handlers.
   */
  connect(events: ViewportEvents): () => void {
    this.events = events
    return () => { if (this.events === events) this.events = null }
  }

  /**
   * Adopt the loaded turn anchors without querying the DOM.
   * @param turns - ordered loaded turns from the committed Chat snapshot.
   */
  updateTurns(turns: ReturnType<ChatSnapshot['navigation']['items']>): void {
    this.turns = turns
  }

  /**
   * Resolve the tail from the committed turn index.
   * @returns the latest loaded turn, or null for an empty window.
   */
  get latestTurn(): number | null {
    return this.turns.at(-1)?.turn ?? null
  }

  /** Whether this viewport's resident slot owns the scrollport. */
  get isActive(): boolean { return this.active }

  /**
   * Pause or resume a resident slot's viewport without detaching listeners or reading layout. A returning slot
   * asks for a layout delivery, from which the reading policy places it as it places any opened Session.
   * @param active - whether this slot owns the shared scrollport.
   */
  setActive(active: boolean): void {
    if (this.active === active) return
    this.active = active
    this.manualAnchor = false
    this.onScreen = null
    this.syncOverflowAnchor()
    if (active) {
      this.requestLayout()
      return
    }
    this.pendingInitialLayout = false
    this.stopPreserving()
    this.clearReaderIntent()
    this.dropClosing()
  }

  /**
   * Reset transient per-session scroll/paging state while keeping the DOM attachment,
   * ResizeObserver, and wheel/scroll listeners resident across session switches.
   */
  resetForSession(): void {
    this.manualAnchor = false
    this.historyPrepend = null
    this.stopPreserving()
    this.motion.clear()
    this.dropClosing()
    this.syncOverflowAnchor()
    if (this.elements !== null) {
      if (this.elements.spacer !== null) this.elements.spacer.style.height = ''
    }
    this.beforeCommit = null
    this.displaced = null
    this.onScreen = null
    this.pendingInitialLayout = this.isSharedHost
    this.historyScrolling.clear()
    this.clearReaderIntent()
    this.tailRequested = false
    this.tailInput = false
    this.retarget = null
    this.acknowledgeTop(0)
  }

  /** Whether this viewport scrolls inside an enclosing `[data-conversation-scroll]` host with a live ResizeObserver. */
  get isSharedHost(): boolean {
    return this.observer !== null && this.elements !== null && this.elements.scroller !== this.elements.list
  }

  /**
   * Ask for a layout delivery in the next frame even when no size changed: after layout and before paint, so
   * opening or switching Sessions on a shared host never forces synchronous reflow inside a layout effect.
   */
  requestLayout(): void {
    const { observer, elements } = this
    if (!this.isSharedHost || observer === null || elements === null) return
    this.pendingInitialLayout = true
    // Both sizes: a slot attached in the background dropped the deliveries that carried them.
    for (const element of [elements.column, elements.scroller]) {
      observer.unobserve(element)
      observer.observe(element)
    }
  }

  /**
   * A newly attached or session-switched shared scrollport will deliver its natural layout
   * through ResizeObserver before paint, avoiding synchronous forced reflow in useLayoutEffect.
   */
  get awaitingFirstSize(): boolean {
    return this.isSharedHost && this.pendingInitialLayout
  }

  /** Connect the Fenwick-tree virtualizer bridge without changing DOM listener ownership. */
  bindVirtualizer(bridge: VirtualViewportBridge): () => void {
    this.virtualizer = bridge
    return () => { if (this.virtualizer === bridge) this.virtualizer = null }
  }

  /** Whether content growth keeps this scroller at its floor. A reader's movement ends that before it is sampled. */
  get following(): boolean {
    return this.reader !== null && this.reader.follow.active && !this.reader.pending()
  }

  /**
   * Whether the browser itself keeps visible content still when layout changes above it. Following turns it off
   * with a mark that outlasts the reader's first movement, and WebKit has no scroll anchoring at all.
   */
  private get nativelyAnchored(): boolean {
    if (this.elements !== null && this.elements.scroller.style.overflowAnchor === 'none') return false
    return !this.motion.foldActive() && this.reader?.follow.active !== true
      && typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('overflow-anchor', 'auto')
  }

  /**
   * Whether this viewport asks its scrollport to leave native anchoring off: it owns a fold batch or holds a
   * non-tail reading position itself. An inactive resident slot never claims a shared scrollport.
   */
  private get desiresOverflowNone(): boolean {
    if (!this.active) return false
    if (this.motion.foldActive()) return true
    return this.manualAnchor && !this.following
  }

  /**
   * Reconcile this viewport's membership in its scrollport's overflow-anchor group and write the aggregated
   * inline value. The scrollport's initial inline value returns once no attached owner asks for none.
   */
  private syncOverflowAnchor(): void {
    if (this.following) this.manualAnchor = false
    const { scroller } = this.elements ?? {}
    if (scroller === undefined) return
    let group = ChatViewport.overflowAnchors.get(scroller)
    if (group === undefined) {
      group = { baseline: scroller.style.overflowAnchor, owners: new Set() }
      ChatViewport.overflowAnchors.set(scroller, group)
    }
    group.owners.add(this)
    this.anchorScroller = scroller
    ChatViewport.applyOverflowAnchorGroup(scroller, group)
  }

  /** Remove this viewport from its scrollport's overflow-anchor group without disturbing other owners. */
  private releaseOverflowAnchor(): void {
    const scroller = this.anchorScroller
    this.anchorScroller = null
    if (scroller === null) return
    const group = ChatViewport.overflowAnchors.get(scroller)
    if (group === undefined) return
    group.owners.delete(this)
    if (group.owners.size === 0) {
      ChatViewport.overflowAnchors.delete(scroller)
      if (scroller.style.overflowAnchor !== group.baseline) scroller.style.overflowAnchor = group.baseline
      return
    }
    ChatViewport.applyOverflowAnchorGroup(scroller, group)
  }

  private static applyOverflowAnchorGroup(scroller: HTMLElement, group: OverflowAnchorGroup): void {
    let value = group.baseline
    for (const owner of group.owners) {
      if (!owner.desiresOverflowNone) continue
      value = 'none'
      break
    }
    if (scroller.style.overflowAnchor !== value) scroller.style.overflowAnchor = value
  }

  /** Whether a fold batch owns the scroller and its closing rows. */
  get folding(): boolean {
    return this.motion.foldActive()
  }

  /** @param listener - callback after the last fold. @returns cancellation for a pending callback. */
  onFoldIdle(listener: () => void): () => void {
    return this.motion.onFoldIdle(listener)
  }

  /** Whether the transcript has boxes to read; a hidden surface keeps committing rows without any. */
  get laidOut(): boolean {
    return this.elements !== null && this.elements.column.offsetHeight > 0
  }

  /** Whether this Session's own content is what the scrollport shows. */
  private get showing(): boolean {
    return this.active && this.laidOut && !this.awaitingFirstSize
  }

  /** Whether visible content must not move: nothing else is positioning the scroller. */
  private get holdsContent(): boolean {
    return this.showing && this.reader?.follow.animating !== true
      && (this.motion.foldActive() || this.virtualizer?.isFolding?.() === true
        || !this.following || this.reader?.pending() === true)
  }

  private contentOnScreen(): ScreenHold[] {
    const { column, scroller } = this.elements!
    return visibleContent(flowRows(column), scroller.getBoundingClientRect()).map(describeScreenHold)
  }

  /**
   * Record what is on screen before React changes the DOM.
   * @param leaving - whether this commit hands the shared scrollport to another Session.
   */
  willCommit(leaving: boolean): void {
    this.beforeCommit = null
    if (!this.active || this.elements === null) return
    if (leaving) {
      this.events?.beforeLeave?.()
      return
    }
    // A scroll whose event is still ahead happened before this commit; only a later change is layout. The reading
    // policy learns of it now, or a reader who just left the tail would be taken back to it by this commit.
    if (!this.awaitingFirstSize && this.laidOut) {
      const scroll = this.readScroll()
      // A resize can clamp the old position before its scroll event arrives.
      // Move the reference down to that floor before shifting it with the
      // incoming rows, or a later return to the tail can look like an echo.
      if (scroll !== null && !scroll.movedByReader && this.observation.top > scroll.metrics.floor) {
        this.acknowledgeTop(scroll.metrics.top)
      }
      if (scroll?.movedByReader === true && this.following && scroll.metrics.floor - scroll.metrics.top >= 1) {
        this.events?.scroll(scroll)
      }
    }
    this.top = this.elements.scroller.scrollTop
    const { displaced } = this
    const priorOnScreen = this.onScreen
    this.settleLayout()
    if (!this.nativelyAnchored) this.rebaseOnScreen(priorOnScreen)
    if (this.holdsContent) this.beforeCommit = displaced ?? this.contentOnScreen()
  }

  /**
   * Keep that content still in the committed layout, before anything else reads or moves it. Native anchoring
   * usually has; it does nothing at the top edge, for rows it lost, or while it is off.
   */
  didCommit(): void {
    const held = this.beforeCommit
    this.beforeCommit = null
    if (!this.active || this.elements === null || this.awaitingFirstSize) return
    this.syncVirtualBlockObservation()
    // Shorter content also moves the scroller, by lowering its floor: that is layout, not the reader.
    const moved = held === null ? 0 : this.displacementOf(held)
    this.shiftWithLayout(moved ?? 0)
    if (held !== null && (moved === null || Math.abs(this.displacementOf(held) ?? 0) > 0.5)) this.displaced = held
    // A new slice replaces estimated rows with real ones, which moves the floor a following reader rests on.
    if (this.virtualizer?.onCommit?.() === true) this.followMeasuredTail()
    if (this.onScreen !== null && this.holdsContent && !this.nativelyAnchored) this.rebaseOnScreen(this.onScreen)
    else this.recordOnScreen()
    this.retainFocus()
  }

  private followMeasuredTail(): void {
    if (!this.following || this.awaitingFirstSize || this.motion.foldActive() || this.reader?.follow.animating === true) return
    const scroll = this.readScroll()
    if (scroll === null || scroll.movedByReader) return
    this.shiftWithLayout(scroll.metrics.floor - scroll.metrics.top)
  }

  private displacementOf(held: readonly ScreenHold[]): number | null {
    const { column, scroller } = this.elements!
    const rows = flowRows(column)
    const live: HeldElement[] = []
    for (const item of held) {
      const element = liveScreenElement(item, rows)
      if (element === undefined) continue
      if (item.flowKey === undefined) live.push({ element, top: item.top })
      else live.push({ element, top: item.top, flowKey: item.flowKey })
    }
    return displacementOf(live, scroller.getBoundingClientRect().top, rows)
  }

  /** Move with content a layout change displaced. This is not a reading movement, so attribution moves along. */
  private shiftWithLayout(distance: number): void {
    const { scroller } = this.elements!
    if (Math.abs(distance) > 0.5) scroller.scrollTop += distance
    const top = scroller.scrollTop
    if (top !== this.top) {
      this.observation = { top: this.observation.top + top - this.top, landing: null }
      this.top = top
    }
  }

  /**
   * Attribute and complete the displacement of a layout change that no commit of this view announced. Callers record
   * what is on screen again once they are done moving.
   */
  private settleLayout(): void {
    if (this.elements === null || this.awaitingFirstSize) return
    if (!this.following && (this.readerIntent || this.onScreen !== null || this.reader?.pending() === true)) this.manualAnchor = true
    this.syncOverflowAnchor()
    const { scroller } = this.elements
    this.displaced = null
    const held = this.onScreen
    this.onScreen = null
    const moved = held === null || !this.holdsContent || this.motion.foldActive() ? null
      : this.displacementOf(held.content)
    this.shiftWithLayout(moved === null ? 0 : moved + scroller.scrollTop - held!.top)
  }

  /**
   * Remember what is on screen where no browser anchoring will keep it. A following reader's content is recorded
   * too: they can leave the tail in the same frame as a layout change, before any event says so.
   */
  private recordOnScreen(): void {
    if (!this.following && this.holdsContent && (this.top > 0.5 || this.manualAnchor)) this.manualAnchor = true
    this.syncOverflowAnchor()
    this.onScreen = !this.showing || this.nativelyAnchored || this.motion.foldActive() ? null
      : { content: this.contentOnScreen(), top: this.elements!.scroller.scrollTop }
  }

  /**
   * Carry the current on-screen anchor forward across layout deliveries and commits that have not painted a new
   * anchor choice, updating screen offsets and scroller position without switching the reference element.
   * @param prior - on-screen record to carry forward, or null when none is held.
   */
  private rebaseOnScreen(prior: { readonly content: readonly ScreenHold[] } | null): void {
    if (prior === null || this.elements === null || !this.showing || this.motion.foldActive()) {
      this.onScreen = null
      return
    }
    const viewportTop = this.elements.scroller.getBoundingClientRect().top
    const rows = flowRows(this.elements.column)
    const content: ScreenHold[] = []
    for (const item of prior.content) {
      const element = liveScreenElement(item, rows)
      if (element === undefined) continue
      const rect = element.getBoundingClientRect()
      if (rect.height <= 0) continue
      content.push({ ...item, element, top: rect.top - viewportTop })
    }
    this.onScreen = content.length === 0 ? null : { content, top: this.elements.scroller.scrollTop }
  }

  /** Adopt a scroller position that this viewport or its reading policy chose. */
  private acknowledgeTop(top: number, landing: ViewportLanding | null = null): void {
    this.observation = { top, landing }
    this.top = top
  }

  /** @returns the transcript depth at the scrollport's top edge, counted from the first row, or null when detached. */
  transcriptDepth(): number | null {
    if (this.elements === null) return null
    const { column, scroller } = this.elements
    const first = flowRoot(column).firstElementChild
    if (!(first instanceof HTMLElement)) return null
    const margin = first.hasAttribute('data-chat-virtual-spacer') ? 0 : Number.parseFloat(getComputedStyle(first).marginTop) || 0
    return scroller.getBoundingClientRect().top - first.getBoundingClientRect().top + margin
  }

  /** @returns the first mounted row on screen and the distance scrolled past its top edge, or null inside a spacer. */
  topRow(): { readonly flowKey: string; readonly into: number } | null {
    if (this.elements === null) return null
    const displaced = this.displaced?.find(held => held.flowKey !== undefined)
    if (displaced !== undefined) return { flowKey: displaced.flowKey!, into: -displaced.top }
    const { column, scroller } = this.elements
    const viewport = scroller.getBoundingClientRect()
    const rows = flowRows(column)
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (rows[middle]!.getBoundingClientRect().bottom > viewport.top) high = middle
      else low = middle + 1
    }
    for (let index = low; index < rows.length; index++) {
      const row = rows[index]
      const rect = row!.getBoundingClientRect()
      if (rect.top >= viewport.bottom && viewport.height > 0) return null
      const flowKey = row instanceof HTMLElement ? row.dataset.chatFlowKey : undefined
      if (rect.height > 0 && flowKey !== undefined) return { flowKey, into: viewport.top - rect.top }
    }
    return null
  }

  /** Read the settled size of every mounted row and the margin above it. */
  measureRows(): MeasuredRow[] {
    if (this.elements === null || !this.laidOut || this.motion.foldActive()) return []
    const measured: MeasuredRow[] = []
    let previousBottom: number | null = null
    let belowSpacer = false
    for (const row of flowRoot(this.elements.column).children) {
      if (!(row instanceof HTMLElement)) continue
      if (row.hasAttribute('data-chat-virtual-spacer')) {
        belowSpacer = previousBottom === null
        continue
      }
      const rect = row.getBoundingClientRect()
      const flowKey = row.dataset.chatFlowKey
      if (flowKey !== undefined) {
        const gap = rect.height === 0 ? 0
          : previousBottom !== null ? Math.max(0, rect.top - previousBottom)
            : belowSpacer ? null : Number.parseFloat(getComputedStyle(row).marginTop) || 0
        measured.push({ flowKey, height: rect.height, gap })
      }
      if (rect.height > 0) previousBottom = rect.bottom
    }
    return measured
  }

  /** Observe the mounted rows while spacers stand for the rest; a short transcript's column size covers them all. */
  private syncVirtualBlockObservation(): void {
    const observer = this.observer
    if (observer === null || this.elements === null) return
    const flow = flowRoot(this.elements.column)
    const mounted = new Set<HTMLElement>()
    if (flow.querySelector(':scope > [data-chat-virtual-spacer]') !== null) {
      for (const child of flow.children) {
        if (child instanceof HTMLElement && child.dataset.chatFlowKey !== undefined) mounted.add(child)
      }
    }
    for (const element of this.observedVirtualBlocks) {
      if (mounted.has(element)) continue
      observer.unobserve(element)
      this.observedVirtualBlocks.delete(element)
    }
    for (const element of mounted) {
      if (this.observedVirtualBlocks.has(element)) continue
      this.observedVirtualBlocks.add(element)
      observer.observe(element)
    }
  }

  /**
   * Move focus to the scrollport after the focused row scrolled out of the mounted window.
   * Otherwise focus falls back to the page, and scrolling keys stop reaching the transcript.
   */
  private retainFocus(): void {
    const focused = this.focused
    if (focused === null || focused.isConnected || this.elements === null) return
    this.focused = null
    const { scroller } = this.elements
    const active = scroller.ownerDocument.activeElement
    if (active !== null && active !== scroller.ownerDocument.body) return
    if (!scroller.hasAttribute('tabindex')) {
      scroller.tabIndex = -1
      scroller.style.outline = 'none'
    }
    scroller.focus({ preventScroll: true })
  }

  private readonly onFocusIn = (event: FocusEvent): void => {
    this.focused = event.target instanceof HTMLElement && this.elements?.column.contains(event.target) === true
      ? event.target : null
  }

  /**
   * Keep margins that a moved window boundary changes from sliding the rows below. The first mounted row gives its
   * margin to the top spacer, and the column transitions margins for folding rows. Runs before anything reads the
   * new layout; {@link releaseLeadRow} ends it.
   */
  holdLeadRow(): void {
    const column = this.elements?.column
    let lead = column === undefined ? null
      : flowRoot(column).querySelector(':scope > [data-chat-virtual-spacer="top"]')?.nextElementSibling ?? null
    while (lead !== null && lead.matches('[hidden], [data-chat-empty], :empty')) lead = lead.nextElementSibling
    const rows = [this.leadRow, lead]
    this.leadRow = lead
    if (rows[0] === rows[1] || column?.hasAttribute('data-chat-motion') !== true) return
    for (const row of rows) {
      if (!(row instanceof HTMLElement) || !row.isConnected || row.hasAttribute('data-chat-motion')) continue
      row.style.transition = 'none'
      this.heldLeadRows.push(row)
    }
  }

  /** Let the rows held by {@link holdLeadRow} transition again, now that their margins are applied. */
  releaseLeadRow(): void {
    for (const row of this.heldLeadRows.splice(0)) {
      // A fold that started in this commit owns the row's transition.
      if (row.hasAttribute('data-chat-motion')) continue
      void getComputedStyle(row).marginTop
      row.style.transition = ''
    }
  }

  /** Return the mounted column element, when attached. */
  columnElement(): HTMLElement | null {
    return this.elements?.column ?? null
  }

  /**
   * Scroll to a transcript depth chosen by the virtualizer.
   * @param depth - distance from the first row to the scrollport's top edge.
   */
  scrollToOffset(depth: number): void {
    const metrics = this.metrics()
    const current = this.transcriptDepth()
    if (metrics === null || current === null) return
    this.write(metrics.top + depth - current, metrics, null)
    this.invalidate()
  }

  /** Discard geometry-dependent landing knowledge while retaining scroll attribution. */
  invalidate(): void {
    this.observation.landing = null
  }

  private spacerHeight(): number {
    const spacer = this.elements?.spacer
    return spacer == null ? 0 : Number.parseFloat(spacer.style.height) || 0
  }

  private setSpacer(height: number): void {
    const spacer = this.elements?.spacer
    if (spacer == null) return
    const next = height <= 0 ? '' : `${Math.ceil(height)}px`
    if (spacer.style.height !== next) spacer.style.height = next
  }

  /**
   * Connect the reading policy that fold batches consult.
   * @param reader - follow intent and the tail-landing commit.
   * @returns a disposer that disconnects only this reader.
   */
  bindReader(reader: FoldReader): () => void {
    this.reader = reader
    return () => { if (this.reader === reader) this.reader = null }
  }

  /**
   * Land the pending or running fold batch at the tail instead of starting a separate scroll.
   * @param follow - follow controller whose native animation yields to the batch.
   * @param input - whether the reader's own input requests the landing; a content change, such as a Turn
   * ending, requests it in place of the immediate follow.
   * @returns whether a fold owns the tail movement.
   */
  followInputFold(follow: ScrollFollow, input: boolean): boolean {
    // Rows still closing on CSS transitions after a batch have no batch to consume the request.
    if (this.elements === null || this.reader === null || !this.motion.inputActive()) return false
    this.interruptFollow(follow)
    this.tailRequested = true
    this.tailInput ||= input
    this.retarget?.()
    return true
  }

  /**
   * Drive one fold batch on its frame clock. A tail landing ends at the floor, never above the reader's
   * compensated position; a reader landing keeps the visible content still. Both install only the room
   * the landing lacks.
   * @returns the batch driver, or null while detached or without a reading policy.
   */
  private foldDriver(): InputFoldDriver | null {
    const elements = this.elements
    const reader = this.reader
    if (elements === null || reader === null) return null
    const { follow } = reader
    let tail = false
    let start = 0
    let base = 0
    let target = 0
    let removed = 0
    let growth = 0
    let initialHeight = 0
    let finalRoom = 0
    let previousExtent = 0
    // Sending empties the composer, whose reserve pads the list below the column.
    const extent = (): number => elements.column.offsetHeight
      + (Number.parseFloat(getComputedStyle(elements.list).paddingBottom) || 0)
    let previousProgress = 0
    let segmentProgress = 0
    let segmentTop = 0
    let written = 0
    const closing: InputFoldBox[] = []
    const travelling = new Set<HTMLElement>()
    // A visible row outside the batch measures spacing that snaps when the batch starts and ends.
    let reference: HTMLElement | null = null
    let referenceTop = 0
    let viewportTop = 0
    const screenTop = (element: HTMLElement): number => element.getBoundingClientRect().top - viewportTop
    const aim = (): void => {
      const finalHeight = initialHeight - removed + growth
      const height = elements.scroller.clientHeight
      target = tail ? Math.max(base, finalHeight - height, 0) : base
      finalRoom = target === 0 ? 0 : Math.max(0, target + height - finalHeight)
    }
    const restart = (): void => {
      segmentTop = elements.scroller.scrollTop
      segmentProgress = previousProgress
    }
    const automatic = (cancelled: boolean): boolean => !(cancelled && tail)
    const position = (progress: number, cancelled: boolean): number => {
      if (!automatic(cancelled)) return elements.scroller.scrollTop
      const remaining = segmentProgress === 1 ? 1 : (progress - segmentProgress) / (1 - segmentProgress)
      return segmentTop + (target - segmentTop) * remaining
    }
    const room = (top: number, progress: number, cancelled: boolean): number => Math.max(
      automatic(cancelled) ? finalRoom : 0,
      top + elements.scroller.clientHeight - (initialHeight + (growth - removed) * progress),
    )
    return {
      begin: (boxes) => {
        // Own input lands at the tail; otherwise an unsampled reading movement outranks follow intent.
        tail = this.tailRequested || (follow.active && !reader.pending())
        const input = this.tailInput
        this.tailRequested = false
        this.tailInput = false
        viewportTop = elements.scroller.getBoundingClientRect().top
        start = elements.scroller.scrollTop
        const originalRoom = this.spacerHeight()
        initialHeight = Math.max(elements.column.offsetHeight, elements.scroller.scrollHeight - originalRoom)
        if (tail && !input) {
          // The batch replaces the immediate follow of a reader pinned to the tail, following content that
          // overflows with no fold room: content that grew outside the batch since that paint, such as a Turn's
          // duration control, is taken before the first frame as following takes streaming growth, so the
          // batch only animates its own rows.
          const pinned = originalRoom === 0 && this.settledContent > elements.scroller.clientHeight
            && follow.active && !reader.pending() && !follow.animating
          const external = elements.scroller.scrollHeight - originalRoom - this.settledContent
          if (external > 0.5 && pinned) {
            elements.scroller.scrollTop = start + external
            start = elements.scroller.scrollTop
            this.acknowledgeTop(start)
          }
        }
        let above = 0
        const below: HTMLElement[] = []
        for (const box of boxes) {
          const amount = box.height + box.marginTop
          const top = box.element.getBoundingClientRect().top - box.marginTop
          if (box.closing) {
            removed += amount
            above += Math.max(0, Math.min(amount, viewportTop - top))
            if (top >= viewportTop) below.push(box.element)
            closing.push(box)
          } else {
            growth += amount
            if (top < viewportTop) above -= amount
          }
        }
        if (!tail) reference = this.readingReference()
        const snapAnchor = reference ?? this.readingReference()
          ?? closing.find(box => box.element.getBoundingClientRect().top >= viewportTop)?.element ?? null
        const snapBefore = snapAnchor === null ? 0 : screenTop(snapAnchor)
        elements.column.dataset.inputFold = ''
        if (snapAnchor !== null) {
          const snap = screenTop(snapAnchor) - snapBefore
          if (Math.abs(snap) > 0.5) {
            if (tail) {
              elements.scroller.scrollTop = Math.max(0, elements.scroller.scrollTop + snap)
              start = elements.scroller.scrollTop
              initialHeight = Math.max(elements.column.offsetHeight, elements.scroller.scrollHeight - originalRoom)
            } else {
              above -= snap
            }
          }
          if (reference !== null) referenceTop = screenTop(reference)
        }
        base = Math.max(0, start - above)
        segmentTop = start
        written = start
        previousExtent = extent()
        aim()
        // This reserve only prevents an intermediate clamp; the final frame installs the exact deficit.
        this.setSpacer(Math.max(originalRoom, finalRoom, removed))
        if (tail) follow.setFollowing(true)
        // A newer tail request also takes over a batch whose target a reading gesture cancelled.
        this.retarget = () => {
          tail = true
          follow.setFollowing(true)
          this.motion.resumeInput()
          aim()
          restart()
          if (target <= segmentTop) return
          for (const box of closing) {
            // A box fading in place carries a visual translate; its layout position excludes it.
            const shift = Number.parseFloat(box.element.style.translate.split(' ')[1] ?? '') || 0
            if (box.element.getBoundingClientRect().top - shift - box.marginTop >= viewportTop) travelling.add(box.element)
          }
        }
        // Scrolling forward past closing rows shows them shrinking; faded rows would leave their space empty.
        if (tail && target > start) for (const element of below) travelling.add(element)
        return travelling
      },
      prepare: (progress, cancelled) => {
        if (this.elements !== elements) return
        if (!tail) {
          // Reader scrolling between frames moves the reading position the batch keeps still.
          const drift = elements.scroller.scrollTop - written
          if (Math.abs(drift) > 0.5) {
            base = Math.max(0, base + drift)
            segmentTop += drift
            // The reference moves on screen with the reader's scroll; only layout changes are corrected.
            referenceTop -= drift
            aim()
          }
        }
        const added = extent() - previousExtent
        if (added !== 0) {
          initialHeight += added
          aim()
          restart()
        }
        const top = position(progress, cancelled)
        // Growing the room before shrinking boxes avoids a native clamp between writes.
        this.setSpacer(Math.max(this.spacerHeight(), room(top, progress, cancelled)))
      },
      frame: (progress, cancelled) => {
        if (this.elements !== elements) return 0
        const top = position(progress, cancelled)
        elements.scroller.scrollTop = top
        this.setSpacer(room(top, progress, cancelled))
        written = elements.scroller.scrollTop
        // Earlier frames keep the reference still; only its final position is compared at finish.
        if (reference !== null && progress === 1) referenceTop = screenTop(reference)
        if (automatic(cancelled)) this.acknowledgeTop(written)
        previousExtent = extent()
        previousProgress = progress
        return written - start
      },
      finish: (cancelled) => {
        this.retarget = null
        this.tailRequested = false
        this.tailInput = false
        if (this.elements !== elements) return
        // Commit the final sibling margins while their fold transition override still applies.
        void elements.column.offsetHeight
        delete elements.column.dataset.inputFold
        if (!tail || cancelled) {
          if (!tail && reference?.isConnected === true && reference.closest('[hidden]') === null) {
            // Committing the hidden rows settles their neighbours' spacing; keep the reference still.
            const shift = screenTop(reference) - referenceTop
            if (Math.abs(shift) > 0.5) {
              const top = elements.scroller.scrollTop + shift
              const content = elements.scroller.scrollHeight - this.spacerHeight()
              this.setSpacer(Math.max(this.spacerHeight(), top + elements.scroller.clientHeight - content))
              elements.scroller.scrollTop = top
            }
          }
          const metrics = scrollMetrics(elements.scroller)
          const height = elements.scroller.scrollHeight - this.spacerHeight()
          this.setSpacer(metrics.top === 0 ? 0 : Math.max(0, metrics.top + metrics.height - height))
          if (tail) this.invalidate()
          else this.acknowledgeTop(elements.scroller.scrollTop)
          this.virtualizer?.onScroll?.(false)
          return
        }
        // The estimate can differ from the committed layout, for example settled sibling spacing.
        // Land on the actual content: never above the target, and at the real floor when content reaches past it.
        const content = elements.scroller.scrollHeight - this.spacerHeight()
        const clientHeight = elements.scroller.clientHeight
        const top = Math.max(target, content - clientHeight, 0)
        this.setSpacer(top === 0 ? 0 : Math.max(0, top + clientHeight - content))
        elements.scroller.scrollTop = top
        const metrics = scrollMetrics(elements.scroller)
        const landing = { metrics, position: null, turn: this.latestTurn }
        this.acknowledgeTop(metrics.top, landing)
        reader.landedAtTail(landing)
        this.virtualizer?.onScroll?.(false)
      },
    }
  }

  /**
   * Find the first visible top-level row at or below the scrollport top that holds no batch box.
   * Binary search over the ordered top-level rows reads O(log n) boxes.
   * @returns the reference row, or null when every visible row folds.
   */
  private readingReference(): HTMLElement | null {
    const elements = this.elements
    if (elements === null) return null
    const viewport = elements.scroller.getBoundingClientRect()
    // Slot anchors use display:contents: their children are the top-level rows.
    const rows = flowRows(elements.column)
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((rows[middle] as Element).getBoundingClientRect().bottom > viewport.top) high = middle
      else low = middle + 1
    }
    for (let index = low; index < rows.length; index++) {
      const row = rows[index] as HTMLElement
      if (row.hasAttribute('hidden')) continue
      const rect = row.getBoundingClientRect()
      if (rect.top >= viewport.bottom) return null
      if (rect.height === 0 || rect.bottom <= viewport.top) continue
      if (row.hasAttribute('data-chat-motion') || row.querySelector('[data-chat-motion]') !== null) continue
      return row
    }
    return null
  }

  /**
   * Measure, before the first row of a commit closes at once, the rows a following reader's shrink keeps
   * still: the first row visible in the last painted layout, the rows after it that were on screen, and the
   * rows above it within one scrollport.
   * Rows above the closing rows keep their painted screen positions, which the commit did not move; the same
   * commit can add rows between them and the closing rows, as a Turn's duration control does, so rows from
   * the closing rows on are placed against the current end. Reads happen only when rows close, never on the
   * following path's size observations. A measurement the same frame's size observation does not use is
   * discarded after that frame.
   * @param element - the first row of this commit to close.
   */
  private measureClosing(element: HTMLElement): void {
    const elements = this.elements
    const reader = this.reader
    if (elements === null || reader === null || this.closing !== null || !element.isConnected) return
    if (!reader.follow.active || reader.follow.animating || reader.pending()) return
    if (this.paging !== null || this.motion.foldActive() || this.motion.inputActive()) return
    const scroller = elements.scroller
    const scrollHeight = scroller.scrollHeight
    const height = scroller.clientHeight
    // The commit has not moved the scroll position, so it is the painted one, within the follow threshold too.
    const painted = scroller.scrollTop + height
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop
    const rows = flowRows(elements.column)
    // End is the content end each row is placed against: painted for rows above the closing rows.
    const end = (row: Element): number => row !== element && !row.contains(element)
      && (element.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING) !== 0 ? painted : scrollHeight
    const screen = (row: Element, offset: number): number => offset - origin - (end(row) - height)
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const row = rows[middle] as Element
      if (screen(row, row.getBoundingClientRect().bottom) > 0) high = middle
      else low = middle + 1
    }
    let first = -1
    for (let index = low; index < rows.length && first < 0; index++) {
      const row = rows[index] as HTMLElement
      const rect = row.getBoundingClientRect()
      if (screen(row, rect.top) >= height) break
      if (rect.height > 0 && !row.hasAttribute('hidden')) first = index
    }
    if (first < 0) return
    const anchors: ShrinkAnchor[] = []
    const add = (row: HTMLElement, rect: DOMRect): void => {
      if (rect.height > 0 && !row.hasAttribute('hidden')) anchors.push({ element: row, fromEnd: end(row) - (rect.top - origin) })
    }
    add(rows[first] as HTMLElement, (rows[first] as HTMLElement).getBoundingClientRect())
    // When the first visible row closes, the reader's eyes are on the rows that follow it on screen.
    for (let index = first + 1; index < rows.length; index++) {
      const row = rows[index] as HTMLElement
      const rect = row.getBoundingClientRect()
      if (screen(row, rect.top) >= height) break
      add(row, rect)
    }
    for (let index = first - 1; index >= 0; index--) {
      const row = rows[index] as HTMLElement
      const rect = row.getBoundingClientRect()
      if (screen(row, rect.bottom) <= -height) break
      add(row, rect)
    }
    this.closing = { rows: anchors, content: scrollHeight - this.spacerHeight() }
    if (typeof requestAnimationFrame === 'function') {
      // This frame's size observation runs before the second callback; nothing later may use the measurement.
      this.closingFrame = requestAnimationFrame(() => {
        this.closingFrame = requestAnimationFrame(() => {
          this.closingFrame = null
          this.closing = null
        })
      })
    }
  }

  private dropClosing(): void {
    this.closing = null
    if (this.closingFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.closingFrame)
    this.closingFrame = null
  }

  /**
   * Keep a following reader's content still after rows closed at once, for example work details at Turn
   * completion: the first visible row keeps its screen position, or, when it closed, the first surviving row
   * that followed it on screen, else the nearest surviving row above it. Room below fills the gap, at most half
   * the scrollport; beyond that the content end stops at the scrollport's middle. Called from the size
   * observation, after layout and before paint; only the observation of the frame that closed the rows uses
   * the measurement, and only while the reader still follows the tail with no fold batch, native animation,
   * unsampled movement, or paging writing positions.
   */
  private keepAboveClosing(): void {
    const closing = this.closing
    const elements = this.elements
    const reader = this.reader
    if (closing === null) return
    this.dropClosing()
    if (elements === null || reader === null || !reader.follow.active || reader.follow.animating || reader.pending()) return
    if (this.paging !== null || this.motion.foldActive() || this.motion.inputActive()) return
    const scroller = elements.scroller
    const content = scroller.scrollHeight - this.spacerHeight()
    // Growth in the same commit can outweigh the closed rows; nothing then shrank to compensate.
    if (content >= closing.content - 0.5) return
    const height = scroller.clientHeight
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop
    const cap = height / 2
    let top = content + cap - height
    for (const row of closing.rows) {
      if (!row.element.isConnected || row.element.closest('[hidden]') !== null) continue
      const rect = row.element.getBoundingClientRect()
      if (rect.height === 0) continue
      top = rect.top - origin - (height - row.fromEnd)
      break
    }
    if (top + height - content > cap) top = content + cap - height
    top = Math.max(0, top)
    this.setSpacer(top === 0 ? 0 : Math.max(0, top + height - content))
    if (scroller.scrollTop !== top) scroller.scrollTop = top
    const metrics = scrollMetrics(scroller)
    this.acknowledgeTop(metrics.top, { metrics, position: null, turn: this.latestTurn })
    this.virtualizer?.onScroll?.(false)
  }

  /**
   * Re-read a saved anchor that is still mounted.
   * @param position - reading position captured before the latest measurement.
   * @returns the anchor's current place, or null when it is unmounted or has not moved.
   */
  refreshPosition(position: ChatScrollPosition): ChatScrollPosition | null {
    const row = this.anchor(position.anchorKey)
    if (row === null || this.elements === null) return null
    const anchorTop = row.getBoundingClientRect().top - this.elements.scroller.getBoundingClientRect().top
    return Math.abs(anchorTop - position.anchorTop) <= 0.5 ? null
      : { ...position, anchorTop, scrollTop: this.elements.scroller.scrollTop }
  }

  /** Clear fold reservations after a display-mode change, allowing the scroll range to shrink. */
  resetBelow(): void {
    this.dropClosing()
    this.setSpacer(0)
    this.invalidate()
  }

  /**
   * Give reserved room back after acknowledged scrolling or content growth without clamping the reader.
   * Holds still during folds and unsampled movement; following includes the room that remains.
   */
  reclaimBelow(): void {
    const elements = this.elements
    if (elements === null || elements.spacer === null) return
    const current = this.spacerHeight()
    if (current === 0 || this.motion.foldActive()) return
    const scroll = this.readScroll()
    // Trimming the range before sampling could misclassify a reader's move as a layout clamp.
    if (scroll === null || scroll.movedByReader) return
    const floorWithoutSpacer = scroll.metrics.floor - current
    this.setSpacer(Math.min(current, Math.max(0, scroll.metrics.top - floorWithoutSpacer)))
  }

  /**
   * Stop an outstanding native follow animation at its current position before a reading gesture.
   * @param follow - follow controller bound to this scrollport.
   */
  interruptFollow(follow: ScrollFollow): void {
    if (!follow.animating) return
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return
    follow.interrupt(this.elements.scroller, metrics)
    this.acknowledgeTop(metrics.top)
  }

  /**
   * Accept a sampled reader position without retaining a known landing.
   * @param metrics - settled reader position used as the next attribution baseline.
   */
  acknowledge(metrics: ViewportMetrics): void {
    this.acknowledgeTop(metrics.top)
    this.reclaimBelow()
  }

  /**
   * Compare the current scroll geometry with the last acknowledged position.
   * @returns current metrics and movement attribution, or null while detached.
   */
  readScroll(): ViewportScroll | null {
    const metrics = this.metrics()
    if (metrics === null) return null
    return {
      metrics,
      movedByReader: Math.abs(metrics.top - Math.min(this.observation.top, metrics.floor)) > 0.5,
    }
  }

  private metrics(): ViewportMetrics | null {
    const scroller = this.elements?.scroller
    if (scroller === undefined) return null
    return scrollMetrics(scroller)
  }

  private anchor(key: string, identity: 'position' | 'node' = 'position'): HTMLElement | null {
    if (this.elements === null) return null
    // Reading anchors name exact parts; Turn navigation names the original Node.
    let nodePart: HTMLElement | null = null
    for (const row of this.elements.list.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden]):not([hidden] *)')) {
      if (row.dataset.chatAnchorKey === key || (identity === 'node' && row.dataset.chatNodeKey === key)) return row
      if (nodePart === null && row.dataset.chatNodeKey === key) nodePart = row
    }
    return nodePart
  }

  /**
   * Capture visible transcript content, excluding Turn controls that relocate when history expands.
   * @returns a visible semantic anchor, or null when no anchor can be resolved.
   */
  capturePosition(): ChatScrollPosition | null {
    const elements = this.elements
    if (elements === null) return null
    const { list, scroller, composer } = elements
    const viewport = scroller.getBoundingClientRect()
    const bottom = composer?.getBoundingClientRect().top ?? viewport.bottom
    let anchor: HTMLElement | null = null
    if (typeof document.elementsFromPoint === 'function' && bottom > viewport.top) {
      const content = list.getBoundingClientRect()
      const left = Math.max(viewport.left, content.left)
      const right = Math.min(viewport.right, content.right)
      const probeX = left + Math.max(0, right - left) / 2
      const probeY = viewport.top + 1
      for (const element of document.elementsFromPoint(probeX, probeY)) {
        if (!(element instanceof HTMLElement)) continue
        const row = element.closest<HTMLElement>('[data-chat-anchor-key]')
        if (row !== null && row.dataset.chatFlowKind !== 'turn-process' && list.contains(row)) {
          // An open group's header stays put while older members enter above its body content.
          anchor = row.dataset.chatGroupKey === undefined ? row
            : row.querySelector<HTMLElement>('[data-step-process-content] > [data-chat-anchor-key]:not(:empty):not([hidden]):not([hidden] *)') ?? row
          break
        }
      }
    }
    if (anchor === null) {
      const rows = list.querySelectorAll<HTMLElement>(
        '[data-chat-flow-key]:not([data-chat-group-key]):not([data-chat-flow-kind="turn-process"])'
        + ':not(:empty):not([hidden]):not([hidden] *)',
      )
      let low = 0
      let high = rows.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (rows.item(middle).getBoundingClientRect().bottom > viewport.top) high = middle
        else low = middle + 1
      }
      const row = rows[low]
      anchor = row !== undefined && row.getBoundingClientRect().top < bottom ? row : rows[0] ?? null
    }
    const key = anchor?.dataset.chatAnchorKey
    const anchorTurn = anchor === null ? undefined : rowTurn(anchor)
    return anchor === null || key === undefined ? null : {
      anchorKey: key,
      ...(anchorTurn === undefined ? {} : { anchorTurn }),
      anchorTop: anchor.getBoundingClientRect().top - viewport.top,
      scrollTop: scroller.scrollTop,
    }
  }

  /**
   * Approximate the active Turn by binary-searching outer Node/Group boxes.
   * Gaps retain the last visited Turn candidate, not necessarily the immediate predecessor.
   * A known landing bypasses measurement while its position is unchanged.
   * @param metrics - reusable scroll metrics; omitted callers request a fresh read.
   * @returns the Turn near the reading line, or null while detached or empty.
   */
  readVisibleTurn(metrics = this.metrics()): number | null {
    const knownTurn = this.observation.landing?.turn
    if (knownTurn != null && metrics?.top === this.observation.top) return knownTurn
    const elements = this.elements
    const first = this.turns[0]
    if (elements === null || metrics === null || first === undefined) return null
    const lineOffset = Math.min(96, metrics.height * 0.2)
    const line = elements.scroller.getBoundingClientRect().top + lineOffset
    let box = atReadingLine(flowRoot(elements.column), line)
    while (box !== null) {
      const value = box.getAttribute('data-chat-turn')
      if (value !== null && Number.isSafeInteger(Number(value))) return Number(value)
      const prev = box.previousElementSibling
      box = prev !== null && !prev.hasAttribute('data-chat-virtual-spacer') ? prev : null
    }
    const virtualTurn = this.virtualizer?.turnAtOffset?.((this.transcriptDepth() ?? 0) + lineOffset)
    if (virtualTurn != null) return virtualTurn
    return first.turn
  }

  /**
   * Align a known loaded turn and return its actual clamped position.
   * Mounts a bounded window around unmounted virtualized turns in O(log M).
   * @param turn - loaded turn to align below the scrollport's top edge.
   * @returns the actual landing, or null when its anchor is unavailable.
   */
  scrollToTurn(turn: number, restore?: ChatScrollPosition): ViewportLanding | null {
    const item = this.turns.find(candidate => candidate.turn === turn)
    if (item === undefined) return null
    if (restore !== undefined) {
      let exact = this.anchor(restore.anchorKey)
      if (exact === null) {
        const estimated = this.virtualizer?.revealKey?.(restore.anchorKey, 'top')
          ?? this.virtualizer?.revealTurn?.(restore.anchorTurn ?? turn, restore.anchorKey)
        if (estimated !== null && estimated !== undefined) this.scrollToOffset(estimated)
        exact = this.anchor(restore.anchorKey)
      }
      if (exact !== null) return this.align(exact, restore.anchorTop, turn)
    }
    let row = this.anchor(item.anchorKey, 'node')
    if (row === null) {
      const estimated = this.virtualizer?.revealTurn?.(turn, item.anchorKey)
      if (estimated !== null && estimated !== undefined) this.scrollToOffset(estimated)
      row = this.anchor(item.anchorKey, 'node')
    }
    return row === null ? null : this.align(row, 24, turn)
  }

  /**
   * Align the nearest available fallback for an unavailable turn anchor.
   * @param turn - minimum turn number for a mounted fallback row.
   * @returns the fallback landing, or null when no eligible row exists.
   */
  scrollToTurnAtOrAfter(turn: number): ViewportLanding | null {
    if (this.elements === null) return null
    const findMounted = (): { row: HTMLElement; candidate: number } | null => {
      for (const row of this.elements!.list.querySelectorAll<HTMLElement>('[data-chat-turn]:not([hidden]):not([hidden] *)')) {
        const candidate = Number(row.dataset.chatTurn)
        if (Number.isSafeInteger(candidate) && candidate >= turn) return { row, candidate }
      }
      return null
    }
    let found = findMounted()
    if (found === null) {
      const estimated = this.virtualizer?.revealTurn?.(turn)
      if (estimated !== null && estimated !== undefined) {
        this.scrollToOffset(estimated)
        found = findMounted()
      }
    }
    return found === null ? null : this.align(found.row, 24, found.candidate)
  }

  /**
   * Restore a semantic anchor with a raw-position fallback.
   * @param position - semantic scroll memory; raw top is used only if its row is absent.
   * @returns the actual landing, or null while detached.
   */
  restore(position: ChatScrollPosition): ViewportLanding | null {
    let row = this.anchor(position.anchorKey)
    if (row === null) {
      const targetTurn = position.anchorTurn ?? position.history?.turn
      const estimated = this.virtualizer?.revealKey?.(position.anchorKey, 'top')
        ?? (targetTurn !== undefined ? this.virtualizer?.revealTurn?.(targetTurn, position.anchorKey) : null)
      if (estimated !== null && estimated !== undefined) this.scrollToOffset(estimated)
      row = this.anchor(position.anchorKey)
    }
    if (row !== null) return this.align(row, position.anchorTop, null)
    const metrics = this.metrics()
    return metrics === null ? null : this.write(position.scrollTop, metrics, null)
  }

  /** Capture a manual paging anchor without consulting automatic-consumption blockers. */
  beginManualPaging(): void {
    if (this.elements === null) return
    if (this.elements.scroller.scrollTop <= 0.5) this.beginPaging()
    else {
      this.beginPreserving()
      if (!this.preserving) this.beginPaging()
    }
  }

  /** Retain the first eligible transcript seat in DOM order; selection reads no geometry. */
  beginPaging(): void {
    this.stopPreserving()
    const row = this.pagingAnchor()
    if (row !== null) this.retain(row)
  }

  private pagingAnchor(): HTMLElement | null {
    if (this.elements === null) return null
    return this.elements.list.querySelector<HTMLElement>(
      '[data-chat-paging-anchor]:not(:empty):not([hidden]):not([hidden] *)',
    )
  }

  /**
   * Retain one old row and its inner/outer offsets for paging and later content growth.
   * @param position - an explicit landing to retain; omitted callers capture the current reading position.
   */
  beginPreserving(position: ChatScrollPosition | null = this.capturePosition()): void {
    this.stopPreserving()
    if (position === null) return
    const row = this.anchor(position.anchorKey)
    if (row === null) return
    this.retain(row, position)
  }

  private measurePaging(row: HTMLElement, position?: ChatScrollPosition, previousGroup?: PagingPosition['group']): PagingPosition | null {
    const elements = this.elements
    const key = row.dataset.chatAnchorKey
    if (elements === null || key === undefined) return null
    const top = row.getBoundingClientRect().top
    const body = row.closest<HTMLElement>('[data-step-process-body]')
    const content = body?.querySelector<HTMLElement>('[data-step-process-content]')
    const group = body === null || content == null ? null
      : { body, content, top: previousGroup?.top ?? top - body.getBoundingClientRect().top }
    const anchorTurn = rowTurn(row)
    return {
      row, group,
      position: position ?? {
        anchorKey: key,
        ...(anchorTurn === undefined ? {} : { anchorTurn }),
        anchorTop: top - elements.scroller.getBoundingClientRect().top,
        scrollTop: elements.scroller.scrollTop,
      },
    }
  }

  private retain(row: HTMLElement, position?: ChatScrollPosition): PagingPosition | null {
    const paging = this.measurePaging(row, position)
    if (paging === null) return null
    this.retainPaging(paging)
    return paging
  }

  private retainPaging(paging: PagingPosition): void {
    this.stopPreserving()
    this.paging = paging
    if (paging.group !== null) this.observer?.observe(paging.group.content)
  }

  /** Release paging ownership and its content-size observation. */
  stopPreserving(): void {
    const group = this.paging?.group
    if (group != null) this.observer?.unobserve(group.content)
    this.paging = null
  }

  /**
   * Expose retained paging ownership to navigation and resize policy.
   * @returns whether a paging row is retained for subsequent layout changes.
   */
  get preserving(): boolean { return this.paging !== null }

  /**
   * Compensate inner scrolling first, then the outer scrollport, within their actual scroll ranges.
   * An inner write pauses its bound follow controller so the reading anchor takes priority.
   * @returns the actual landing, or null when no visible retained row remains.
   */
  preserve(): ViewportLanding | null {
    const paging = this.resolvePaging(this.paging)
    if (paging === null) {
      this.stopPreserving()
      return null
    }
    if (paging !== this.paging) this.retainPaging(paging)
    return this.applyPaging(paging)
  }

  private resolvePaging(paging: PagingPosition | null): PagingPosition | null {
    const elements = this.elements
    if (paging === null || elements === null) return null
    if (!elements.list.contains(paging.row)) {
      // Segmentation can remount the same semantic row under another group.
      const replacement = this.anchor(paging.position.anchorKey)
      if (replacement === null) return null
      paging = this.measurePaging(replacement, paging.position, paging.group)
      if (paging === null) return null
    }
    return paging.row.closest('[hidden]') !== null || paging.row.matches(':empty') ? null : paging
  }

  /** Restore the captured screen position; native anchoring already applied to this change needs no further correction. */
  private applyPaging(paging: PagingPosition): ViewportLanding | null {
    const elements = this.elements
    if (elements === null) return null
    const { row, group, position } = paging
    if (group !== null && group.body.contains(row)) {
      const top = row.getBoundingClientRect().top - group.body.getBoundingClientRect().top
      const metrics = scrollMetrics(group.body)
      const target = Math.max(0, Math.min(metrics.floor, metrics.top + top - group.top))
      if (metrics.top !== target) {
        const follow = ScrollFollow.forElement(group.body)
        if (follow === undefined) group.body.scrollTop = target
        else {
          follow.jump(group.body, metrics, target)
          follow.setFollowing(false)
        }
      }
    }
    const metrics = this.metrics()
    if (metrics === null) return null
    const top = row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top
    const target = metrics.top + top - position.anchorTop
    return this.write(target, metrics, null, { key: position.anchorKey, top, turn: position.anchorTurn ?? rowTurn(row) })
  }

  /**
   * Align with the physical floor, including fold room that newer content has not yet filled.
   * @param follow - independent follow intent and scrolling controller.
   * @param behavior - immediate positioning, or one native animation for a reader-caused tail change.
   * @returns the actual floor landing, or null while detached. A smooth landing reports the starting
   * position; native scroll delivery moves it.
   */
  scrollToBottom(follow: ScrollFollow, behavior: 'instant' | 'smooth' = 'instant'): ViewportLanding | null {
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return null
    this.manualAnchor = false
    this.syncOverflowAnchor()
    this.acknowledgeTop(metrics.top)
    this.reclaimBelow()
    const landing: ViewportLanding = {
      metrics: follow.toBottom(this.elements.scroller, scrollMetrics(this.elements.scroller), behavior),
      position: null,
      turn: this.latestTurn,
    }
    this.acknowledgeTop(landing.metrics.top, landing)
    this.virtualizer?.onScroll?.(false)
    this.recordOnScreen()
    return landing
  }

  private align(row: HTMLElement, offset: number, turn: number | null): ViewportLanding | null {
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return null
    const top = row.getBoundingClientRect().top - this.elements.scroller.getBoundingClientRect().top
    return this.write(metrics.top + top - offset, metrics, turn, {
      key: row.dataset.chatAnchorKey,
      top,
      turn: turn ?? rowTurn(row),
    })
  }

  private write(
    target: number, metrics: ViewportMetrics, turn: number | null,
    anchor?: { key: string | undefined; top: number; turn?: number | undefined },
  ): ViewportLanding | null {
    if (this.elements === null) return null
    const top = Math.max(0, Math.min(metrics.floor, target))
    if (top !== metrics.top) this.elements.scroller.scrollTop = top
    const actual = this.elements.scroller.scrollTop
    const anchorTurn = anchor?.turn ?? (turn ?? undefined)
    const landing: ViewportLanding = {
      metrics: { ...metrics, top: actual },
      turn,
      position: anchor?.key === undefined ? null : {
        anchorKey: anchor.key,
        ...(anchorTurn === undefined ? {} : { anchorTurn }),
        anchorTop: anchor.top - (actual - metrics.top),
        scrollTop: actual,
      },
    }
    this.acknowledgeTop(actual, landing)
    this.virtualizer?.onScroll?.(false)
    this.recordOnScreen()
    return landing
  }

  /**
   * Track the history control for request-distance checks.
   * @param element - stable history control, or null when its view unmounts.
   */
  readonly setHistoryEdge = (element: HTMLDivElement | null): void => {
    this.historyEdge = element
  }

  private pruneHistoryScrolling(): void {
    for (const target of this.historyScrolling) {
      if (this.elements?.scroller.contains(target as Node) !== true) {
        this.historyScrolling.delete(target)
      }
    }
  }

  /**
   * Confirm the actual history distance immediately before an automatic request.
   * @returns whether the control is within two viewport heights.
   */
  confirmHistoryStart(): boolean {
    const scroller = this.elements?.scroller
    if (scroller === undefined || this.historyEdge === null || this.historyHeight <= 0) return false
    if (!this.active || this.awaitingFirstSize) return false
    const distance = scroller.getBoundingClientRect().top - this.historyEdge.getBoundingClientRect().bottom
    return distance <= this.historyHeight * 2
  }

  /**
   * Expose held input to history status copy.
   * @returns whether a touch or pointer remains down.
   */
  get historyInputHeld(): boolean { return this.historyTouch || this.historyPointer }

  /**
   * Select consumption behavior from current input and motion state. With native anchoring off, an outer scroll
   * still awaiting scrollend defers consumption instead of retaining a paging anchor over reader movement.
   * @returns the blocker or positioning path for a prepared page.
   */
  historyConsumption(): 'motion' | 'touch' | 'pointer' | 'inner-scroll' | 'unavailable' | 'native' | 'preserve' | 'prepend' {
    const elements = this.elements
    if (elements === null) return 'unavailable'
    if (this.historyTouch) return 'touch'
    if (this.historyScrolling.size > 0
      && (this.historyScrolling.size !== 1 || !this.historyScrolling.has(elements.scroller))) return 'inner-scroll'
    if (this.motion.active() || this.reader?.follow.animating) return 'motion'
    if (this.historyPointer) return 'pointer'
    if (this.historyScrolling.size === 0) return elements.scroller.scrollTop <= 0.5 ? 'prepend' : 'preserve'
    if (this.preserving || typeof CSS === 'undefined' || !CSS.supports('overflow-anchor', 'auto')) return 'unavailable'
    if (elements.scroller.style.overflowAnchor === 'none') return 'inner-scroll'
    return elements.scroller.scrollTop <= 0.5 ? 'prepend' : 'native'
  }

  /**
   * Capture one top-edge prepend anchor without acquiring continuous scroll ownership.
   * @returns whether an old paging row was captured.
   */
  beginHistoryPrepend(): boolean {
    const row = this.pagingAnchor()
    this.historyPrepend = row === null ? null : this.measurePaging(row)
    return this.historyPrepend !== null
  }

  /** Clear an unapplied one-shot correction when its page was not consumed. */
  cancelHistoryPrepend(): void { this.historyPrepend = null }

  /**
   * Correct a committed prepend once, then release positioning ownership.
   * @returns the compensated landing for reading memory, or null when no anchor remains.
   */
  finishHistoryPrepend(): ViewportLanding | null {
    const pending = this.historyPrepend
    this.historyPrepend = null
    const paging = this.resolvePaging(pending)
    return paging === null ? null : this.applyPaging(paging)
  }

  private readonly onHistoryScroll = (event: Event): void => {
    if (!this.active) return
    // A scroll event captured on the scroller targets the scroller or a scrolled descendant element.
    const target = event.target as Element
    if (target === this.elements?.scroller || target.hasAttribute('data-step-process-body')) {
      this.historyScrolling.add(target)
    }
  }

  private readonly onHistoryPointerDown = (): void => {
    if (!this.active) return
    if (!this.awaitingFirstSize && this.elements !== null && this.elements.scroller.scrollTop !== this.top) {
      this.onScroll({ target: this.elements.scroller } as unknown as Event)
    }
    this.historyPointer = true
    this.events?.history?.()
  }
  private readonly onHistoryTouch = (): void => {
    if (!this.active) return
    this.historyTouch = true
    this.events?.history?.()
  }
  private readonly onHistoryRelease = (event: Event): void => {
    if (!this.active) return
    if (event.type === 'pointerup' || event.type === 'pointercancel') {
      this.historyPointer = false
      // A plain click/tap without scrolling never fires scrollend; clear stale readerIntent
      // on the next frame so switching sessions later doesn't force synchronous layout reads.
      this.scheduleReaderIntentReset()
    }
    if (event.type === 'touchend' || event.type === 'touchcancel') {
      this.historyTouch = 'touches' in event && (event as TouchEvent).touches.length > 0
      if (!this.historyTouch) this.scheduleReaderIntentReset()
    }
    this.events?.history?.()
  }

  private clearReaderIntent(): void {
    this.readerIntent = false
    if (this.readerIntentFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.readerIntentFrame)
    }
    this.readerIntentFrame = null
  }

  private scheduleReaderIntentReset(): void {
    if (!this.readerIntent || this.readerIntentFrame !== null || typeof requestAnimationFrame !== 'function') return
    this.readerIntentFrame = requestAnimationFrame(() => {
      this.readerIntentFrame = null
      if (!this.historyPointer && !this.historyTouch && this.historyScrolling.size === 0) {
        this.readerIntent = false
      }
    })
  }

  private readonly onScroll = (event: Event): void => {
    if (!this.active || this.elements === null || event.target !== this.elements.scroller) return
    // The shared scroller still holds the outgoing Session's position; the first layout delivery places this one.
    if (this.awaitingFirstSize) return
    const top = this.elements.scroller.scrollTop
    this.top = top
    const programmaticEcho = this.observation.landing !== null && top === this.observation.top
    const scroll = programmaticEcho ? null : this.readScroll()
    if (scroll !== null) {
      this.invalidate()
      if (!scroll.movedByReader) this.observation = { top: scroll.metrics.top, landing: null }
      // The policy decides first whether the reader left the tail; the slice depends on it.
      if (this.paging !== null) this.events?.resize()
      else this.events?.scroll(scroll)
    }
    // Layout can change between the movement and this event.
    this.settleLayout()
    this.virtualizer?.onScroll?.(scroll?.movedByReader === true)
    this.virtualizer?.cover?.()
    this.recordOnScreen()
  }

  private readonly onScrollEnd = (event: Event): void => {
    if (!this.active) return
    if (event.target !== null) this.historyScrolling.delete(event.target)
    this.events?.history?.()
    if (event.target === this.elements?.scroller) {
      this.readerIntent = false
      this.events?.scrollEnd(true)
      this.reclaimBelow()
    } else if ((event.target as Element).hasAttribute('data-step-process-body')) this.events?.scrollEnd(false)
  }

  private readonly onIntent = (event: Event): void => {
    if (!this.active) return
    if (event.type === 'keydown' || event.type === 'pointerdown') {
      if ((event.target as Partial<Element>).closest?.('[data-composer-seat]') != null) return
      if (event.type === 'keydown' && !SCROLL_KEYS.has((event as KeyboardEvent).key)) return
    }
    this.readerIntent = true
    if (!this.following) this.manualAnchor = true
    this.syncOverflowAnchor()
    this.events?.intent?.()
    if (this.paging === null) return
    this.stopPreserving()
    this.events?.interact()
  }
}

/**
 * Bind viewport resource ownership to the component's layout lifetime.
 * @returns one viewport owner and the element refs attached for this mount.
 */
export function useChatViewport(): {
  viewport: ChatViewport
  listRef: RefObject<HTMLDivElement | null>
  columnRef: RefObject<HTMLDivElement | null>
} {
  const listRef = useRef<HTMLDivElement | null>(null)
  const columnRef = useRef<HTMLDivElement | null>(null)
  const [viewport] = useState(() => new ChatViewport())
  useLayoutEffect(() => {
    if (listRef.current === null || columnRef.current === null) return
    viewport.attach(listRef.current, columnRef.current)
    return () => { viewport.detach() }
  }, [viewport])
  return { viewport, listRef, columnRef }
}
