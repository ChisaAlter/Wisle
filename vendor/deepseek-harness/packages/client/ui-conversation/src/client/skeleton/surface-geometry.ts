/**
 * Single geometry and surface-chrome owner for one resident ConversationSurface (ADR-05).
 *
 * Replaces legacy per-session ResizeObservers, unmount-compensation WeakMap
 * caches, and recursive DOM tree crawlers with one resident geometry owner.
 *
 * Invariants:
 * - Zero `getComputedStyle` or synchronous `clientWidth`/`clientHeight` reads
 *   during React render or `useLayoutEffect` mount hot paths.
 * - One `ResizeObserver` per resident surface observes `body`, `scroller`, `seat`, and the centered hero stack.
 * - Publishes an immutable `SurfaceGeometrySnapshot` and writes CSS custom
 *   properties (`--dsh-conversation-column-width`, `--dsh-chat-user-width`,
 *   `--dsh-conversation-viewport-width`, `--dsh-conversation-viewport-height`,
 *   `--dsh-composer-live-height`, `--dsh-composer-height`, `--dsh-composer-reserve`)
 *   only when values actually change.
 */
import { createContext, useContext } from 'react'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Immutable geometry snapshot shared by all consumers within one ConversationSurface. */
export interface SurfaceGeometrySnapshot {
  readonly revision: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly columnWidth: number
  readonly composerHeight: number
  readonly reservedBottom: number
  readonly presentationMode: 'settling' | 'hero' | 'active'
}

/** Explicit surface-level chrome flags (overlay views, tail-follow, popovers). */
export interface SurfaceChromeFlags {
  readonly hasOverlay: boolean
  readonly followingTail: boolean
}

const INITIAL_GEOMETRY: SurfaceGeometrySnapshot = Object.freeze({
  revision: 0,
  viewportWidth: 0,
  viewportHeight: 0,
  columnWidth: 0,
  composerHeight: 0,
  reservedBottom: 0,
  presentationMode: 'hero',
})

/** localStorage key for the dragged transcript width preference (px). */
export const CONVERSATION_WIDTH_PREF_KEY = 'dsh.conversation.contentWidth'
const CONTENT_MIN = 640
const CONTENT_EDGE_BUDGET = 176

/** Read a valid persisted width preference, or null when absent or corrupt. */
export function readConversationWidthPreference(): number | null {
  if (typeof localStorage === 'undefined') return null
  const raw = localStorage.getItem(CONVERSATION_WIDTH_PREF_KEY)
  if (raw === null) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

/** Resolve the width displayed for one measured Conversation column. */
export function resolveConversationContentWidth(columnWidth: number, preference: number | null): number {
  const max = Math.max(CONTENT_MIN, columnWidth - CONTENT_EDGE_BUDGET)
  if (preference !== null) return Math.min(Math.max(preference, CONTENT_MIN), max)
  return Math.max(680, Math.min(columnWidth * 0.64, 880))
}

function readComposerUserWidth(container: HTMLElement): number | null {
  const raw = container.dataset.composerUserWidth
  if (raw === undefined) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

function setPixels(element: HTMLElement, property: string, pixels: number): void {
  const value = `${pixels}px`
  if (element.style.getPropertyValue(property) !== value) {
    element.style.setProperty(property, value)
  }
}

const POPOVER_SELECTOR = '[data-trigger-menu], [aria-expanded="true"], [data-composer-overlay] [data-dsh-motion="popover"]:not([aria-hidden="true"])'

function isTranscriptFlowRoot(el: Element): boolean {
  return el.hasAttribute('data-conversation-resident-view')
    || el.hasAttribute('data-chat-flow') || el.getAttribute('data-slot') === 'conversation.chat.flow'
}

/**
 * Shallowly inspect direct non-flow view roots under the scroller for explicit
 * view markers without crawling transcript flow trees or calling `querySelector`.
 */
function readDirectViewMarkers(
  scroller: HTMLElement,
  seat: HTMLElement | null,
): { hasOverlay: boolean; followingTail: boolean } {
  let hasOverlay = scroller.hasAttribute('data-has-composer-overlay')
  let followingTail = scroller.hasAttribute('data-chat-following-tail')
  const stack: Element[] = []
  for (let child = scroller.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child !== seat && !isTranscriptFlowRoot(child)) stack.push(child)
  }
  // Bounded depth traversal over wrapper slots (max 4 levels, never entering chat flow).
  let depth = 0
  let level = stack
  while (level.length > 0 && depth < 5 && (!hasOverlay || !followingTail)) {
    const nextLevel: Element[] = []
    for (const el of level) {
      if (!hasOverlay && el.hasAttribute('data-conversation-composer-overlay')) hasOverlay = true
      if (!followingTail && el.hasAttribute('data-chat-following-tail')) followingTail = true
      if (hasOverlay && followingTail) break
      for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child !== seat && !isTranscriptFlowRoot(child)) nextLevel.push(child)
      }
    }
    level = nextLevel
    depth += 1
  }
  return { hasOverlay, followingTail }
}

/**
 * Single owner of ResizeObserver measurements, CSS geometry variables, and
 * explicit overlay/tail state for one resident ConversationSurface.
 */
export class SurfaceGeometryController {
  private readonly store = createSnapshotStore<SurfaceGeometrySnapshot>(INITIAL_GEOMETRY)
  readonly snapshot: ObservableSnapshot<SurfaceGeometrySnapshot> = this.store

  private bodyEl: HTMLDivElement | null = null
  private scrollerEl: HTMLDivElement | null = null
  private seatEl: HTMLDivElement | null = null
  private stackEl: HTMLDivElement | null = null
  private observer: ResizeObserver | null = null
  private activeFlips: Animation[] = []
  private prevBorderWidth: number | undefined
  private prevEndInset = 0
  private dockedReservedBottom = 0
  private collapsed = false
  private presentationMode: 'settling' | 'hero' | 'active' = 'hero'
  private explicitOverlayCount = 0
  private explicitFollowingTail: boolean | undefined
  private onCollapseGuardTriggered: (() => void) | undefined
  private collapseObserver: MutationObserver | null = null
  private onHeroResize: (() => void) | undefined
  private readonly isEmbedded: boolean

  constructor(variant: 'main' | 'embedded') {
    this.isEmbedded = variant === 'embedded'
  }

  /** Latest immutable geometry snapshot. */
  get current(): SurfaceGeometrySnapshot {
    return this.store.getSnapshot()
  }

  /** Register an explicit overlay view (e.g. Trajectory/Stats) without DOM scanning. */
  registerOverlay(): () => void {
    this.explicitOverlayCount += 1
    if (this.collapsed) this.onCollapseGuardTriggered?.()
    let active = true
    return () => {
      if (!active) return
      active = false
      this.explicitOverlayCount = Math.max(0, this.explicitOverlayCount - 1)
    }
  }

  /** Publish explicit transcript tail-follow state from the active viewport. */
  setFollowingTail(following: boolean | undefined): void {
    this.explicitFollowingTail = following
  }

  /** Update current presentation mode (`hero` | `settling` | `active`). */
  setPresentationMode(mode: 'settling' | 'hero' | 'active'): void {
    if (this.presentationMode === mode) return
    const prevMode = this.presentationMode
    this.presentationMode = mode
    if (mode === 'active' && prevMode !== 'active' && this.scrollerEl !== null) {
      if (this.dockedReservedBottom > 0) {
        setPixels(this.scrollerEl, '--dsh-composer-reserve', this.dockedReservedBottom)
        setPixels(this.scrollerEl, '--dsh-composer-height', this.dockedReservedBottom)
        setPixels(this.scrollerEl, '--dsh-composer-live-height', this.dockedReservedBottom)
      } else {
        // Hero seat must never leak its full-viewport height into an active session's reserve.
        this.scrollerEl.style.removeProperty('--dsh-composer-reserve')
        this.scrollerEl.style.removeProperty('--dsh-composer-height')
        this.scrollerEl.style.removeProperty('--dsh-composer-live-height')
      }
    }
    this.publish({ presentationMode: mode })
  }

  /** Update composer collapse state and manage the lightweight collapse guard observer. */
  setCollapsed(collapsed: boolean, onExpandNeeded?: () => void): void {
    this.collapsed = collapsed
    this.onCollapseGuardTriggered = onExpandNeeded
    this.syncCollapseObserver()
  }

  /** Attach the resident `[data-conversation-content]` container. */
  attachBody(el: HTMLDivElement | null): void {
    if (this.bodyEl === el) return
    if (this.bodyEl !== null) this.observer?.unobserve?.(this.bodyEl)
    this.bodyEl = el
    if (el !== null) this.ensureObserver()?.observe(el, { box: 'border-box' })
  }

  /** Attach the resident `[data-conversation-scroll]` container. */
  attachScroller(el: HTMLDivElement | null): void {
    if (this.scrollerEl === el) return
    if (this.scrollerEl !== null) this.observer?.unobserve?.(this.scrollerEl)
    this.scrollerEl = el
    if (el !== null) this.ensureObserver()?.observe(el, { box: 'content-box' })
    this.syncCollapseObserver()
  }

  /** Attach the resident `[data-composer-seat]` container. */
  attachSeat(el: HTMLDivElement | null): void {
    if (this.seatEl === el) return
    if (this.seatEl !== null) this.observer?.unobserve?.(this.seatEl)
    this.seatEl = el
    if (el !== null) this.ensureObserver()?.observe(el, { box: 'border-box' })
    this.syncCollapseObserver()
  }

  /** Attach the composer stack element used for horizontal end-reserve FLIP. */
  attachStack(el: HTMLDivElement | null): void {
    this.stackEl = el
  }

  /** Read explicit + shallow surface chrome flags (no recursive transcript scan). */
  readChromeFlags(): SurfaceChromeFlags {
    if (this.scrollerEl === null) {
      return {
        hasOverlay: this.explicitOverlayCount > 0,
        followingTail: this.explicitFollowingTail === true,
      }
    }
    const markers = readDirectViewMarkers(this.scrollerEl, this.seatEl)
    return {
      hasOverlay: this.explicitOverlayCount > 0 || markers.hasOverlay,
      followingTail: this.explicitFollowingTail ?? markers.followingTail,
    }
  }

  /** Whether any open popover or overlay currently blocks composer collapse. */
  hasCollapseBlockers(knownOverlay?: boolean): boolean {
    if (knownOverlay === true || this.explicitOverlayCount > 0) return true
    if (knownOverlay === undefined && this.scrollerEl !== null) {
      if (readDirectViewMarkers(this.scrollerEl, this.seatEl).hasOverlay) return true
    }
    return this.seatEl !== null && this.seatEl.querySelector(POPOVER_SELECTOR) !== null
  }

  /** Re-apply `--dsh-conversation-column-width` and `--dsh-chat-user-width` after width drag commits. */
  publishColumnWidths(columnWidth: number): void {
    const body = this.bodyEl
    if (body === null || columnWidth <= 0) return
    setPixels(body, '--dsh-conversation-column-width', columnWidth)
    const composerWidth = readComposerUserWidth(body)
    if (composerWidth !== null) {
      const clamped = Math.min(composerWidth, Math.max(248, columnWidth - 32))
      setPixels(body, '--dsh-chat-user-width', clamped)
      return
    }
    const preference = readConversationWidthPreference()
    if (preference === null) {
      if (body.style.getPropertyValue('--dsh-chat-user-width') !== '') {
        body.style.removeProperty('--dsh-chat-user-width')
      }
    } else {
      setPixels(body, '--dsh-chat-user-width', resolveConversationContentWidth(columnWidth, preference))
    }
  }

  /**
   * Observe the centered stack for the lifetime of one draft. A fresh observation
   * delivers its initial size even when the previous draft had identical bounds.
   * @param stack - The composer stack inside the full-height hero seat.
   * @param onResize - Reads the card position after stack or viewport layout.
   * @returns Stops tracking the draft without detaching the other surface elements.
   */
  observeHeroStack(stack: HTMLElement, onResize: () => void): () => void {
    const observer = this.ensureObserver()
    this.onHeroResize = onResize
    observer?.observe(stack, { box: 'border-box' })
    return () => {
      observer?.unobserve(stack)
      this.onHeroResize = undefined
    }
  }

  /** Dispose observers and animations on surface unmount. */
  dispose(): void {
    this.observer?.disconnect()
    this.observer = null
    this.onHeroResize = undefined
    this.collapseObserver?.disconnect()
    this.collapseObserver = null
    this.cancelFlips()
    if (this.scrollerEl !== null) {
      this.scrollerEl.style.removeProperty('--dsh-composer-live-height')
      this.scrollerEl.style.removeProperty('--dsh-composer-height')
      this.scrollerEl.style.removeProperty('--dsh-conversation-viewport-height')
    }
    this.bodyEl = null
    this.scrollerEl = null
    this.seatEl = null
    this.stackEl = null
  }

  private ensureObserver(): ResizeObserver | null {
    if (this.observer !== null) return this.observer
    if (typeof ResizeObserver === 'undefined') return null
    this.observer = new ResizeObserver((entries) => { this.handleResize(entries) })
    return this.observer
  }

  private handleResize(entries: readonly ResizeObserverEntry[]): void {
    const body = this.bodyEl
    const scroller = this.scrollerEl
    const seat = this.seatEl

    let nextColumnWidth = this.current.columnWidth
    let nextViewportWidth = this.current.viewportWidth
    let nextViewportHeight = this.current.viewportHeight
    let nextComposerHeight = this.current.composerHeight
    let nextReservedBottom = this.current.reservedBottom

    const bodyEntry = body === null ? undefined : entries.find(e => e.target === body)
    const scrollerEntry = scroller === null ? undefined : entries.find(e => e.target === scroller)
    const seatEntry = seat === null ? undefined : entries.find(e => e.target === seat)

    if (bodyEntry !== undefined && body !== null && !this.isEmbedded) {
      const box = bodyEntry.borderBoxSize?.[0]
      const width = box !== undefined ? Math.round(box.inlineSize) : Math.round(bodyEntry.contentRect.width)
      if (width > 0) {
        nextColumnWidth = width
        this.publishColumnWidths(width)
      }
    }

    if (scrollerEntry !== undefined && scroller !== null) {
      const borderBox = scrollerEntry.borderBoxSize?.[0]
      const contentBox = scrollerEntry.contentBoxSize?.[0]
      const borderWidth = borderBox !== undefined ? Math.round(borderBox.inlineSize) : Math.round(scrollerEntry.contentRect.width)
      const contentWidth = contentBox !== undefined ? Math.round(contentBox.inlineSize) : Math.round(scrollerEntry.contentRect.width)
      // Inside ResizeObserver delivery, layout is already committed; clientWidth
      // captures the exact viewport width including end-reserve and excluding scrollbar gutter.
      const width = scroller.clientWidth > 0 ? scroller.clientWidth : borderWidth
      const height = scroller.clientHeight > 0
        ? scroller.clientHeight
        : Math.round(borderBox?.blockSize ?? scrollerEntry.contentRect.height)

      if (borderWidth > 0) {
        const endInset = Math.max(0, borderWidth - contentWidth)
        this.animateEndReserveFlip(scroller, borderWidth, endInset)
      }
      if (body !== null && width > 0) {
        nextViewportWidth = width
        setPixels(body, '--dsh-conversation-viewport-width', width)
      }
      if (height > 0) {
        nextViewportHeight = height
        setPixels(scroller, '--dsh-conversation-viewport-height', height)
      }
    }

    if (seatEntry !== undefined && scroller !== null) {
      const seatBox = seatEntry.borderBoxSize?.[0]
      const height = seatBox !== undefined ? Math.round(seatBox.blockSize) : Math.round(seatEntry.contentRect.height)
      // Ignore 0px reports from hidden background desktop tabs, and skip
      // publishing full-viewport hero seat heights onto the hidden scrollport
      // (avoids 134px <-> 823px custom-property churn across blank switches).
      if (height > 0 && (this.presentationMode === 'active' || this.dockedReservedBottom === 0)) {
        nextComposerHeight = height
        setPixels(scroller, '--dsh-composer-live-height', height)
        setPixels(scroller, '--dsh-composer-height', height)
        if (this.presentationMode === 'active' && (!this.collapsed || this.dockedReservedBottom === 0)) {
          this.dockedReservedBottom = height
          nextReservedBottom = height
          // In this delivery, before paint: a frame with the seat's new height over the old reserve has a
          // different scroll range, and the browser clamps a transcript resting near its floor.
          setPixels(scroller, '--dsh-composer-reserve', height)
        }
      }
    }

    if (this.collapsed && this.hasCollapseBlockers()) {
      this.onCollapseGuardTriggered?.()
    }

    this.publish({
      viewportWidth: nextViewportWidth,
      viewportHeight: nextViewportHeight,
      columnWidth: nextColumnWidth,
      composerHeight: nextComposerHeight,
      reservedBottom: nextReservedBottom,
    })
    if (this.onHeroResize !== undefined) {
      // A hidden tab has no usable start position for the glide.
      const stackEntry = entries.find(entry => entry.target === this.stackEl)
      if (stackEntry === undefined || stackEntry.contentRect.height > 0) this.onHeroResize()
    }
  }

  private publish(patch: Partial<Omit<SurfaceGeometrySnapshot, 'revision'>>): void {
    const prev = this.current
    const viewportWidth = patch.viewportWidth ?? prev.viewportWidth
    const viewportHeight = patch.viewportHeight ?? prev.viewportHeight
    const columnWidth = patch.columnWidth ?? prev.columnWidth
    const composerHeight = patch.composerHeight ?? prev.composerHeight
    const reservedBottom = patch.reservedBottom ?? prev.reservedBottom
    const presentationMode = patch.presentationMode ?? prev.presentationMode
    if (
      viewportWidth === prev.viewportWidth
      && viewportHeight === prev.viewportHeight
      && columnWidth === prev.columnWidth
      && composerHeight === prev.composerHeight
      && reservedBottom === prev.reservedBottom
      && presentationMode === prev.presentationMode
    ) {
      return
    }
    this.store.set(Object.freeze({
      revision: prev.revision + 1,
      viewportWidth,
      viewportHeight,
      columnWidth,
      composerHeight,
      reservedBottom,
      presentationMode,
    }))
  }

  private cancelFlips(): void {
    for (const anim of this.activeFlips) anim.cancel()
    this.activeFlips.length = 0
  }

  private animateEndReserveFlip(scroller: HTMLElement, nextBorderWidth: number, nextEndInset: number): void {
    const deltaInset = nextEndInset - this.prevEndInset
    const sameOuterWidth = nextBorderWidth === this.prevBorderWidth
    this.prevBorderWidth = nextBorderWidth
    this.prevEndInset = nextEndInset
    if (!sameOuterWidth || Math.abs(deltaInset) < 1) return
    if (!scroller.querySelector('[data-session-panel-moving]')) return
    if (
      document.documentElement.hasAttribute('data-dsh-minimal')
      || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    ) return
    const shiftX = deltaInset / 2
    this.cancelFlips()
    const targets: Array<HTMLElement | null> = [
      scroller.querySelector<HTMLElement>('[data-chat-resident-active] [data-chat-flow]')
        ?? scroller.querySelector<HTMLElement>('[data-chat-flow]'),
      this.stackEl,
    ]
    for (const target of targets) {
      if (target === null || typeof target.animate !== 'function') continue
      this.activeFlips.push(target.animate(
        [{ transform: `translateX(${shiftX}px)` }, { transform: 'translateX(0)' }],
        { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      ))
    }
  }

  private syncCollapseObserver(): void {
    this.collapseObserver?.disconnect()
    this.collapseObserver = null
    if (!this.collapsed || this.seatEl === null || this.scrollerEl === null) return
    if (this.hasCollapseBlockers()) {
      this.onCollapseGuardTriggered?.()
      return
    }
    if (typeof MutationObserver !== 'function') return
    const seat = this.seatEl
    const scroller = this.scrollerEl
    const watchNonFlow = (observer: MutationObserver, el: Element, depth: number): void => {
      if (depth > 4 || el === seat || isTranscriptFlowRoot(el)) return
      observer.observe(el, { childList: true })
      for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
        watchNonFlow(observer, child, depth + 1)
      }
    }
    const observer = new MutationObserver((records, obs) => {
      for (const record of records) {
        if (record.type !== 'childList' || seat.contains(record.target)) continue
        for (const added of record.addedNodes) {
          if (added instanceof Element) watchNonFlow(obs, added, 1)
        }
      }
      if (this.hasCollapseBlockers()) this.onCollapseGuardTriggered?.()
    })
    observer.observe(seat, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'aria-hidden'],
    })
    watchNonFlow(observer, scroller, 0)
    observer.observe(scroller, { childList: true, attributes: true, attributeFilter: ['data-has-composer-overlay'] })
    this.collapseObserver = observer
  }
}

/** Context providing the resident SurfaceGeometryController to descendants (e.g. width controls, viewport). */
export const SurfaceGeometryContext = createContext<SurfaceGeometryController | null>(null)

/** Read the enclosing ConversationSurface's geometry controller, or null outside a surface. */
export function useSurfaceGeometry(): SurfaceGeometryController | null {
  return useContext(SurfaceGeometryContext)
}
