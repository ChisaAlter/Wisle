/** Turn-aware DOM scrolling and geometry, without history-loading or follow policy. */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ChatScrollPosition } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { createFlowMotion, type InputFoldBox, type InputFoldDriver } from './flow-motion.ts'
import { scrollMetrics, ScrollFollow, type ViewportMetrics } from './use-scroll-follow.ts'
export type { ViewportMetrics } from './use-scroll-follow.ts'

/** Optional Fenwick-tree virtualizer bridge connected by ChatView. */
export interface VirtualViewportBridge {
  readonly onScrollTop?: (scrollTop: number, fromReader?: boolean) => void
  readonly onViewportResize?: (viewportHeight: number, columnWidth: number) => void
  readonly onBlocksResize?: (measurements: readonly { readonly flowKey: string; readonly height: number }[]) => void
  readonly onTailLanding?: () => void
  readonly onAnchorAligned?: () => void
  readonly floorEstimated?: () => boolean
  readonly onContentCommit?: () => void
  readonly revealTurn?: (turn: number, preferAnchorKey?: string) => number | null
  readonly revealKey?: (key: string, alignTo?: 'top' | 'center') => number | null
  readonly turnAtOffset?: (offset: number) => number | null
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

const READING_INTENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforematch'] as const
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

/** Owns one Chat scrollport's DOM operations, event listeners, and size observer. */
export class ChatViewport {
  private elements: ViewportElements | null = null
  private observer: ResizeObserver | null = null
  private leadRow: Element | null = null
  private readonly heldLeadRows: HTMLElement[] = []
  private readonly observedVirtualBlocks = new Map<HTMLElement, string>()
  private virtualizer: VirtualViewportBridge | null = null
  /** Reading policy awaits settled geometry and wants every measurement batch, not only structural resizes. */
  restoreHeld = false
  private events: ViewportEvents | null = null
  private focused: HTMLElement | null = null
  private turns: ReturnType<ChatSnapshot['navigation']['items']> = []
  private observation: { top: number; landing: ViewportLanding | null } = { top: 0, landing: null }
  private paging: PagingPosition | null = null
  private historyPrepend: PagingPosition | null = null
  private reader: FoldReader | null = null
  private historyEdge: HTMLElement | null = null
  private historyHeight = 0
  /** True while this viewport's resident slot is the active visible session. */
  private active = true
  /** Pure-memory scroll position captured when a resident slot moves to background (0 DOM reads). */
  private parkedScroll: { readonly top: number; readonly followingTail: boolean } | null = null
  /** True between mount/session-switch and the first post-layout ResizeObserver or pre-paint rAF on a shared host. */
  private pendingInitialLayout = false
  private prePaintLayoutFrame: number | null = null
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
    (active) => {
      if (this.elements !== null) this.elements.scroller.style.overflowAnchor = active ? 'none' : ''
    },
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
        let blockMeasurements: Array<{ readonly flowKey: string; readonly height: number }> | null = null
        let structuralEntry = entries.length === 0
        for (const entry of entries) {
          if (entry.target === elements.scroller) {
            structuralEntry = true
            const h = entry.contentRect.height > 0 ? entry.contentRect.height : elements.scroller.clientHeight
            this.historyHeight = h
            nextViewportHeight = h
          } else if (entry.target === elements.column) {
            structuralEntry = true
            nextColumnWidth = entry.contentRect.width
          } else if (entry.target === elements.list || entry.target === elements.composer) {
            structuralEntry = true
          } else if (entry.target instanceof HTMLElement) {
            const flowKey = this.observedVirtualBlocks.get(entry.target)
            if (flowKey !== undefined) {
              const borderSize = entry.borderBoxSize?.[0]?.blockSize
              const measured = borderSize !== undefined && borderSize > 0 ? borderSize : entry.contentRect.height
              if (Number.isFinite(measured) && measured >= 0) {
                (blockMeasurements ??= []).push({ flowKey, height: measured })
              }
            } else {
              structuralEntry = true
            }
          }
        }
        if (blockMeasurements !== null) {
          this.virtualizer?.onBlocksResize?.(blockMeasurements)
        }
        if (nextViewportHeight > 0 || nextColumnWidth > 0) {
          this.virtualizer?.onViewportResize?.(nextViewportHeight, nextColumnWidth)
        }
        // A held restore retries after every measurement batch.
        if (!structuralEntry && !this.restoreHeld) {
          this.events?.measured?.()
          return
        }
        this.clearDeferredLayout()
        this.settledContent = elements.scroller.scrollHeight - this.spacerHeight()
        this.keepAboveClosing()
        this.reclaimBelow()
        this.invalidate()
        this.pruneHistoryScrolling()
        this.events?.resize()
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
    this.motion.clear()
    if (this.elements !== null) this.elements.scroller.style.overflowAnchor = ''
    this.dropClosing()
    const scroller = this.elements?.scroller
    scroller?.removeEventListener('scroll', this.onHistoryScroll, true)
    scroller?.removeEventListener('pointerdown', this.onHistoryPointerDown, true)
    scroller?.removeEventListener('touchstart', this.onHistoryTouch, true)
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'transitionend', 'transitioncancel']) {
      scroller?.ownerDocument.removeEventListener(type, this.onHistoryRelease, true)
    }
    this.historyHeight = 0
    this.clearDeferredLayout()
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
    this.observation = { top: 0, landing: null }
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

  /**
   * Pause or resume a resident slot's viewport without detaching listeners or reading layout.
   * When moving to background, saves scroll state purely from memory; when returning to
   * foreground on a shared scrollport, restores the slot's scroll position in a deferred rAF
   * unless the caller is restoring a cold semantic history position instead.
   */
  setActive(active: boolean, followingTail: boolean, restoreParked = true): void {
    if (this.active === active) return
    if (!active) {
      this.active = false
      this.parkedScroll = { top: this.observation.top, followingTail }
      this.clearDeferredLayout()
      this.clearReaderIntent()
      this.dropClosing()
      return
    }
    this.active = true
    const parked = this.parkedScroll
    this.parkedScroll = null
    if (!restoreParked) {
      this.clearDeferredLayout()
      return
    }
    if (this.elements === null || !this.isSharedHost || parked === null) return
    if (parked.followingTail) {
      this.deferInitialLayout()
      return
    }
    const restoreTop = parked.top
    this.pendingInitialLayout = true
    if (this.prePaintLayoutFrame === null && typeof requestAnimationFrame === 'function') {
      this.prePaintLayoutFrame = requestAnimationFrame(() => {
        this.prePaintLayoutFrame = null
        if (!this.active || this.elements === null) return
        this.pendingInitialLayout = false
        this.elements.scroller.scrollTop = restoreTop
        this.observation = { top: restoreTop, landing: null }
      })
    } else {
      this.pendingInitialLayout = false
      this.elements.scroller.scrollTop = restoreTop
      this.observation = { top: restoreTop, landing: null }
    }
  }

  /**
   * Reset transient per-session scroll/paging state while keeping the DOM attachment,
   * ResizeObserver, and wheel/scroll listeners resident across session switches.
   */
  resetForSession(): void {
    this.historyPrepend = null
    this.stopPreserving()
    this.motion.clear()
    this.dropClosing()
    if (this.elements !== null) {
      this.elements.scroller.style.overflowAnchor = ''
      if (this.elements.spacer !== null) this.elements.spacer.style.height = ''
    }
    this.clearDeferredLayout()
    this.pendingInitialLayout = this.isSharedHost
    this.historyScrolling.clear()
    this.clearReaderIntent()
    this.tailRequested = false
    this.tailInput = false
    this.retarget = null
    this.observation = { top: 0, landing: null }
  }

  /** Whether this viewport scrolls inside an enclosing `[data-conversation-scroll]` host with a live ResizeObserver. */
  get isSharedHost(): boolean {
    return this.observer !== null && this.elements !== null && this.elements.scroller !== this.elements.list
  }

  /**
   * Arm post-layout pre-paint delivery (ResizeObserver or single fallback rAF if column size is unchanged)
   * so opening or switching sessions on a shared host never forces synchronous reflow inside useLayoutEffect.
   */
  deferInitialLayout(): void {
    if (!this.isSharedHost) return
    this.pendingInitialLayout = true
    if (this.prePaintLayoutFrame === null && typeof requestAnimationFrame === 'function') {
      this.prePaintLayoutFrame = requestAnimationFrame(() => {
        this.prePaintLayoutFrame = null
        if (!this.active || !this.pendingInitialLayout || this.elements === null) return
        this.pendingInitialLayout = false
        if (this.historyHeight === 0) this.historyHeight = this.elements.scroller.clientHeight
        this.settledContent = this.elements.scroller.scrollHeight - this.spacerHeight()
        this.invalidate()
        this.events?.resize()
      })
    }
  }

  private clearDeferredLayout(): void {
    this.pendingInitialLayout = false
    if (this.prePaintLayoutFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.prePaintLayoutFrame)
    }
    this.prePaintLayoutFrame = null
  }

  /**
   * A newly attached or session-switched shared scrollport will deliver its natural layout
   * through ResizeObserver before paint, avoiding synchronous forced reflow in useLayoutEffect.
   */
  get awaitingFirstSize(): boolean {
    return this.isSharedHost && this.pendingInitialLayout
  }

  /** Whether the scroll floor can still move without reader or content changes: unmeasured rows, or a composer beside the list. */
  get floorProvisional(): boolean {
    return this.isSharedHost || this.virtualizer?.floorEstimated?.() === true
  }

  /** Connect the Fenwick-tree virtualizer bridge without changing DOM listener ownership. */
  bindVirtualizer(bridge: VirtualViewportBridge): () => void {
    this.virtualizer = bridge
    return () => { if (this.virtualizer === bridge) this.virtualizer = null }
  }

  /** Whether the browser itself keeps visible rows still when rows above them change height. */
  get nativelyAnchored(): boolean {
    return this.elements !== null && this.elements.scroller.style.overflowAnchor !== 'none'
      && typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('overflow-anchor', 'auto')
  }

  /** Whether a fold batch owns the scroller and its closing rows. */
  get folding(): boolean {
    return this.motion.foldActive()
  }

  /** @param listener - callback after the last fold. @returns cancellation for a pending callback. */
  onFoldIdle(listener: () => void): () => void {
    return this.motion.onFoldIdle(listener)
  }

  /** Read the attached scroller's actual scrollTop without forcing layout, or null when detached. */
  currentScrollTop(): number | null {
    return this.elements === null ? null : this.elements.scroller.scrollTop
  }

  /** Apply the virtualizer's relative prepend correction before DOM paging anchors correct absolutely. */
  settleVirtualPrepend(): void {
    this.virtualizer?.onContentCommit?.()
  }

  /**
   * Synchronize currently mounted virtualized block elements with the viewport's single ResizeObserver.
   * No-op (unobserves all blocks) when virtualization is inactive for short transcripts.
   */
  syncVirtualBlockObservation(active: boolean): void {
    const observer = this.observer
    if (observer === null) {
      this.observedVirtualBlocks.clear()
      return
    }
    if (!active || this.elements === null) {
      for (const el of this.observedVirtualBlocks.keys()) observer.unobserve(el)
      this.observedVirtualBlocks.clear()
      return
    }
    const flow = flowRoot(this.elements.column)
    const nextObserved = new Map<HTMLElement, string>()
    for (const child of flow.children) {
      if (!(child instanceof HTMLElement)) continue
      const fKey = child.dataset.chatFlowKey
      if (fKey === undefined) continue
      nextObserved.set(child, fKey)
      if (!this.observedVirtualBlocks.has(child)) observer.observe(child)
    }
    for (const oldEl of this.observedVirtualBlocks.keys()) {
      if (!nextObserved.has(oldEl)) observer.unobserve(oldEl)
    }
    this.observedVirtualBlocks.clear()
    for (const [el, key] of nextObserved) this.observedVirtualBlocks.set(el, key)
  }

  /**
   * Move focus to the scrollport after the focused row scrolled out of the mounted window.
   * Otherwise focus falls back to the page, and scrolling keys stop reaching the transcript.
   */
  retainFocus(): void {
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

  /** Read the laid-out heights of mounted rows whose ResizeObserver delivery is still ahead. */
  measureVirtualBlocks(flowKeys: ReadonlySet<string>): Array<{ readonly flowKey: string; readonly height: number }> {
    const measured: Array<{ readonly flowKey: string; readonly height: number }> = []
    for (const [element, flowKey] of this.observedVirtualBlocks) {
      if (flowKeys.has(flowKey)) measured.push({ flowKey, height: element.getBoundingClientRect().height })
    }
    return measured
  }

  /** @returns a mounted row's top on screen, or null when it is not mounted. */
  rowTop(flowKey: string): number | null {
    for (const [element, key] of this.observedVirtualBlocks) {
      if (key === flowKey) return element.getBoundingClientRect().top
    }
    return null
  }

  /**
   * Read the margin above each mounted row, skipping one below the top spacer, whose margin the spacer supplies.
   * Offsets ignore transforms, so rows in motion report their settled layout.
   */
  virtualBlockGaps(): Map<string, number> {
    const gaps = new Map<string, number>()
    let previousBottom: number | null = null
    for (const [element, flowKey] of this.observedVirtualBlocks) {
      const height = element.offsetHeight
      if (height === 0) continue
      const top = element.offsetTop
      if (previousBottom !== null) gaps.set(flowKey, Math.max(0, top - previousBottom))
      else if (element.previousElementSibling?.hasAttribute('data-chat-virtual-spacer') !== true) {
        gaps.set(flowKey, Number.parseFloat(getComputedStyle(element).marginTop) || 0)
      }
      previousBottom = top + height
    }
    return gaps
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

  /** Return the mounted flow root element holding top-level transcript rows, when attached. */
  flowElement(): Element | null {
    return this.elements === null ? null : flowRoot(this.elements.column)
  }

  /** Return the mounted column element, when attached. */
  columnElement(): HTMLElement | null {
    return this.elements?.column ?? null
  }

  /** Scroll directly to a Fenwick-computed pixel offset without re-triggering reader attribution. */
  scrollToOffset(targetTop: number): void {
    const scroller = this.elements?.scroller
    if (scroller === undefined) return
    const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    const clamped = Math.max(0, Math.min(floor, targetTop))
    if (Math.abs(scroller.scrollTop - clamped) > 0.5) scroller.scrollTop = clamped
    this.observation = { top: scroller.scrollTop, landing: null }
  }

  /** Compensate scrollTop for prepend or above-viewport height calibration (anchor drift <= 2px). */
  compensateVirtualOffset(delta: number): void {
    const scroller = this.elements?.scroller
    if (scroller === undefined || Math.abs(delta) < 0.25) return
    const next = Math.max(0, scroller.scrollTop + delta)
    if (Math.abs(scroller.scrollTop - next) > 0.25) scroller.scrollTop = next
    this.observation = { top: scroller.scrollTop, landing: null }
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
            this.observation = { top: start, landing: null }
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
        const referenceBefore = reference === null ? 0 : screenTop(reference)
        elements.column.dataset.inputFold = ''
        if (reference !== null) {
          referenceTop = screenTop(reference)
          above -= referenceTop - referenceBefore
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
        if (automatic(cancelled)) this.observation = { top: written, landing: null }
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
          else this.observation = { top: elements.scroller.scrollTop, landing: null }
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
        this.observation = { top: metrics.top, landing }
        if (metrics.floor - metrics.top < 1) this.virtualizer?.onTailLanding?.()
        reader.landedAtTail(landing)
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
    this.observation = { top: metrics.top, landing: { metrics, position: null, turn: this.latestTurn } }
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
    this.observation = { top: metrics.top, landing: null }
  }

  /**
   * Accept a sampled reader position without retaining a known landing.
   * @param metrics - settled reader position used as the next attribution baseline.
   */
  acknowledge(metrics: ViewportMetrics): void {
    this.observation = { top: metrics.top, landing: null }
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
    const virtualTurn = this.virtualizer?.turnAtOffset?.(metrics.top + lineOffset)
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
    this.observation = { top: metrics.top, landing: null }
    this.reclaimBelow()
    const landing: ViewportLanding = {
      metrics: follow.toBottom(this.elements.scroller, scrollMetrics(this.elements.scroller), behavior),
      position: null,
      turn: this.latestTurn,
    }
    this.observation = { top: landing.metrics.top, landing }
    if (landing.metrics.floor - landing.metrics.top < 1) this.virtualizer?.onTailLanding?.()
    return landing
  }

  private align(row: HTMLElement, offset: number, turn: number | null): ViewportLanding | null {
    const metrics = this.metrics()
    if (metrics === null || this.elements === null) return null
    const top = row.getBoundingClientRect().top - this.elements.scroller.getBoundingClientRect().top
    this.virtualizer?.onAnchorAligned?.()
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
    this.observation = { top: actual, landing }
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
    const distance = scroller.getBoundingClientRect().top - this.historyEdge.getBoundingClientRect().bottom
    return distance <= this.historyHeight * 2
  }

  /**
   * Expose held input to history status copy.
   * @returns whether a touch or pointer remains down.
   */
  get historyInputHeld(): boolean { return this.historyTouch || this.historyPointer }

  /**
   * Select consumption behavior from current input and motion state.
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
    const top = this.elements.scroller.scrollTop
    const programmaticEcho = this.observation.landing !== null && top === this.observation.top
    this.virtualizer?.onScrollTop?.(top, !programmaticEcho)
    if (programmaticEcho) return
    this.invalidate()
    if (this.paging !== null) {
      this.events?.resize()
      return
    }
    const scroll = this.readScroll()
    if (scroll !== null) this.events?.scroll(scroll)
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
