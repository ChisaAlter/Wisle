/**
 * Rows far from the reader skip style, layout and paint of their contents.
 *
 * Every style recalculation and layout pass costs in proportion to the whole transcript, however
 * little changed: sending into a long transcript restyled and relaid out about every element of it
 * (hundreds of milliseconds at 20k nodes), and the tail follow forces such a layout per call. A row
 * more than three screens from the viewport is marked `data-chat-cold`, which the stylesheet turns
 * into `content-visibility: auto` with the row's last measured height as its intrinsic size, so the
 * transcript keeps its exact length and scroll positions. Rows within two screens, the newest rows,
 * and rows holding focus are never marked, so everything the reader can see or reach with a short
 * scroll is laid out and painted exactly as before (paint containment would clip an action row that
 * hangs a few pixels outside its row). The thresholds differ so a row on the boundary does not flap.
 */

import { flushSync } from 'react-dom'

/** Only a measured block of settled turns can release its component tree. */
type PageWindow = {
  sleep: (height: number) => void
  wake: () => void
}
const pages = new WeakMap<Element, PageWindow>()

/** Bind the React page to this viewport's existing observers. */
export function bindHistoryPage(element: HTMLElement, page: PageWindow): () => void {
  pages.set(element, page)
  return () => { pages.delete(element) }
}

function warm(row: Element): void {
  row.removeAttribute(COLD_ATTRIBUTE)
  pages.get(row)?.wake()
}

const EXCLUDED_SEARCH_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG'])
const BLOCK_SEARCH_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
  'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
])
const VISUALLY_HIDDEN_CLASS = /visuallyHidden/i
const PARK_BLOCKER_SELECTOR = '[aria-expanded="true"]:not(:disabled), [data-expanded], [data-chat-motion], '
  + '[contenteditable="true"], textarea, input, select, details[open], canvas, iframe, video, audio, [data-streaming="true"]'

function isExcludedFromSearch(element: Element): boolean {
  if (EXCLUDED_SEARCH_TAGS.has(element.tagName)) return true
  if (element.hasAttribute('data-chat-search-exclude')) return true
  if (element.hasAttribute('hidden') && element.getAttribute('hidden') !== 'until-found') return true
  if (element.getAttribute('aria-hidden') === 'true' && !element.classList.contains('katex-html')) return true
  const cls = typeof element.className === 'string' ? element.className : ''
  return cls !== '' && VISUALLY_HIDDEN_CLASS.test(cls)
}

function nearestSearchBlock(node: Node, root: HTMLElement): Element {
  for (let el = node.parentElement; el !== null && el !== root; el = el.parentElement) {
    if (BLOCK_SEARCH_TAGS.has(el.tagName)) return el
  }
  return root
}

interface SearchTextSegment {
  readonly node: Text
  readonly start: number
  readonly end: number
}

function scanSearchableText(page: HTMLElement): { readonly text: string; readonly segments: SearchTextSegment[] } {
  const segments: SearchTextSegment[] = []
  let text = ''
  let lastBlock: Element | null = null
  const walker = page.ownerDocument.createTreeWalker(page, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        return isExcludedFromSearch(node as Element) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP
      }
      return (node.nodeValue?.length ?? 0) > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    },
  })
  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const node = current as Text
    const value = node.nodeValue ?? ''
    if (value.length === 0) continue
    const block = nearestSearchBlock(node, page)
    if (lastBlock !== null && block !== lastBlock && text.length > 0 && !text.endsWith('\n') && !value.startsWith('\n')) {
      text += '\n'
    }
    const start = text.length
    text += value
    segments.push({ node, start, end: text.length })
    lastBlock = block
  }
  return { text, segments }
}

/** Collect visible and searchable-hidden text with block separators, excluding non-searchable subtrees. */
export function collectSearchableText(page: HTMLElement): string {
  return scanSearchableText(page).text
}

/** Layout and presentation signature used to invalidate cached cold-page heights. */
export function readLayoutSignature(column: HTMLElement, mode: string): string {
  const view = column.ownerDocument.defaultView
  const style = view?.getComputedStyle(column)
  const width = Math.round(column.clientWidth)
  const fontSize = style?.fontSize ?? ''
  const lineHeight = style?.lineHeight ?? ''
  const dpr = Math.round((view?.devicePixelRatio ?? 1) * 100)
  return `${mode}|${String(width)}|${fontSize}|${lineHeight}|${String(dpr)}`
}

function revealSearchableAncestors(node: Node, page: HTMLElement): void {
  for (let el: HTMLElement | null = node.parentElement; el !== page && el !== null; el = el.parentElement) {
    if (el.getAttribute('hidden') === 'until-found') el.dispatchEvent(new Event('beforematch'))
  }
}

function nearestOccurrence(content: string, needle: string, preferredOffset: number): number {
  if (needle.length === 0) return -1
  if (content.slice(preferredOffset, preferredOffset + needle.length) === needle) return preferredOffset
  let best = -1
  let bestDistance = Infinity
  let index = content.indexOf(needle)
  while (index !== -1) {
    const distance = Math.abs(index - preferredOffset)
    if (distance < bestDistance) {
      bestDistance = distance
      best = index
    }
    index = content.indexOf(needle, index + 1)
  }
  return best
}

// A browser find can select the single searchable text node before the
// intersection notification arrives. Carry its offsets into the real seats,
// including a match inside a searchable disclosure. Do not touch other selections.
function selectedMatch(page: HTMLElement): (() => void) | undefined {
  if (!page.hasAttribute('data-chat-parked')) return
  const selection = page.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
  const range = selection.getRangeAt(0)
  if (!page.contains(range.startContainer) || range.startContainer !== range.endContainer) return
  const { startOffset } = range
  const text = range.toString()
  if (text.length === 0) return
  return () => {
    // A local date label or disclosure can change length between releases.
    // Match against the same filtered/block-separated text coordinate space.
    const { text: content, segments } = scanSearchableText(page)
    const from = nearestOccurrence(content, text, startOffset)
    if (from < 0) return
    const to = from + text.length
    const match = page.ownerDocument.createRange()
    let started = false
    for (const seg of segments) {
      if (!started && from < seg.end) {
        match.setStart(seg.node, Math.max(0, from - seg.start))
        started = true
      }
      if (started && to <= seg.end) {
        match.setEnd(seg.node, Math.max(0, to - seg.start))
        const target = match.startContainer.parentElement
        if (target === null) return
        flushSync(() => {
          revealSearchableAncestors(match.startContainer, page)
          if (match.endContainer !== match.startContainer) revealSearchableAncestors(match.endContainer, page)
        })
        selection.removeAllRanges()
        selection.addRange(match)
        target.scrollIntoView({ block: 'center' })
        return
      }
    }
  }
}

/** Synchronously wake one parked history page element if needed. */
export function revealHistoryPage(page: HTMLElement | null): boolean {
  if (page === null || !page.hasAttribute('data-chat-parked')) return false
  flushSync(() => { warm(page) })
  return true
}

/** Mount a requested turn before the existing synchronous anchor lookup. */
export function revealHistoryTurn(column: HTMLElement | null, turn: number): void {
  if (column === null) return
  for (const page of column.querySelectorAll<HTMLElement>('[data-chat-page][data-chat-parked]')) {
    const start = Number(page.dataset.chatPage)
    const end = page.dataset.chatEnd === undefined ? Infinity : Number(page.dataset.chatEnd)
    if (turn >= start && turn < end) {
      flushSync(() => { warm(page) })
      return
    }
  }
}

/** Mount the earliest parked page whose turn range reaches at or after the requested turn. */
export function revealHistoryTurnAtOrAfter(column: HTMLElement | null, turn: number): void {
  if (column === null) return
  for (const page of column.querySelectorAll<HTMLElement>('[data-chat-page][data-chat-parked]')) {
    const end = page.dataset.chatEnd === undefined ? Infinity : Number(page.dataset.chatEnd)
    if (end > turn) {
      flushSync(() => { warm(page) })
      return
    }
  }
}

/** Attribute the stylesheet keys the skipping on. */
export const COLD_ATTRIBUTE = 'data-chat-cold'
/** Registered, non-inherited property carrying the row's last measured height. */
export const COLD_HEIGHT_PROPERTY = '--dsh-chat-cold-height'
/** A cold row warms up when it comes within this distance of the viewport. */
const WARM_MARGIN = '200% 0px 200% 0px'
/** A warm row goes cold beyond this distance. */
const COLD_MARGIN = '300% 0px 300% 0px'
/** The newest rows grow and re-key during a run, and the tail follow reads them. */
const WARM_TAIL = 4

/** Owns the cold marking of one Chat scrollport's rows. */
export class ColdRows {
  private warmObserver: IntersectionObserver | null = null
  private coldObserver: IntersectionObserver | null = null
  private mutations: MutationObserver | null = null
  private scroller: HTMLElement | null = null
  private column: HTMLElement | null = null
  private anchor: Element | null = null
  private readonly watched = new Set<HTMLElement>()
  private finding = false
  private findingScrollTop: number | null = null
  private layoutMode: string | null = null
  private layoutSignature: string | null = null
  private layoutWidth = 0
  private onLayoutInvalidated: ((signature: string) => void) | null = null

  private readonly beforeMatch = (event: Event): void => {
    const page = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-chat-parked]') : null
    if (page === null || !this.watched.has(page)) return
    const restore = selectedMatch(page)
    flushSync(() => { warm(page) })
    restore?.()
  }

  private hasSelectionInsideColumn(selection: Selection | null): boolean {
    if (selection === null || selection.isCollapsed || this.column === null) return false
    const anchor = selection.anchorNode
    const focus = selection.focusNode
    return (anchor !== null && this.column.contains(anchor)) || (focus !== null && this.column.contains(focus))
  }

  private readonly onSelection = (): void => {
    const column = this.column
    const selection = column?.ownerDocument.getSelection()
    if (!selection || column === null) return
    if (this.finding && selection.isCollapsed) { this.resumeParking(); return }
    if (selection.isCollapsed) return
    const parkedTargets = new Set<HTMLElement>()
    const coldTargets: Array<{ page: HTMLElement; node: Node }> = []
    for (const endpoint of [selection.anchorNode, selection.focusNode]) {
      if (endpoint === null || !column.contains(endpoint)) continue
      const holder = endpoint.nodeType === Node.ELEMENT_NODE ? endpoint as Element : endpoint.parentElement
      const page = holder?.closest<HTMLElement>('[data-chat-page]')
      if (!page || !this.watched.has(page)) continue
      if (page.hasAttribute('data-chat-parked')) parkedTargets.add(page)
      else if (page.hasAttribute(COLD_ATTRIBUTE)) coldTargets.push({ page, node: endpoint })
    }
    if (selection.rangeCount > 0 && selection.anchorNode !== selection.focusNode) {
      for (const row of this.watched) {
        if (row.hasAttribute('data-chat-parked') && selection.containsNode(row, true)) parkedTargets.add(row)
      }
    }
    if (parkedTargets.size === 1) {
      const [page] = parkedTargets
      const restore = selectedMatch(page!)
      flushSync(() => { warm(page!) })
      restore?.()
      return
    }
    if (parkedTargets.size > 1) {
      flushSync(() => {
        for (const page of parkedTargets) warm(page)
      })
      return
    }
    // A previous match kept this page mounted when the reader jumped away.
    // Chromium selects a second result there without scrolling its cold box.
    for (const { page, node } of coldTargets) {
      page.removeAttribute(COLD_ATTRIBUTE)
      if (selection.anchorNode === selection.focusNode && node.nodeType === Node.TEXT_NODE) {
        node.parentElement?.scrollIntoView({ block: 'center' })
      }
    }
  }

  private readonly onFindingScroll = (): void => {
    if (!this.finding || this.scroller === null || this.column === null) return
    const selection = this.column.ownerDocument.getSelection()
    if (this.hasSelectionInsideColumn(selection)) return
    const origin = this.findingScrollTop ?? this.scroller.scrollTop
    const threshold = Math.max(this.scroller.clientHeight * 1.5, 400)
    if (Math.abs(this.scroller.scrollTop - origin) > threshold) this.resumeParking()
  }

  private readonly onPointerDown = (event: Event): void => {
    if (!this.finding || this.column === null) return
    const target = event.target instanceof Node ? event.target : null
    if (target !== null && this.column.contains(target)) return
    if (!this.hasSelectionInsideColumn(this.column.ownerDocument.getSelection())) this.resumeParking()
  }

  private readonly onFocusIn = (event: FocusEvent): void => {
    if (!this.finding || this.column === null) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('input,textarea,[contenteditable="true"]') === null) return
    if (!this.hasSelectionInsideColumn(this.column.ownerDocument.getSelection())) this.resumeParking()
  }

  private readonly onWindowResize = (): void => {
    this.checkLayout()
  }

  private resumeParking(): void {
    this.finding = false
    this.findingScrollTop = null
    for (const row of this.watched) {
      if (!pages.has(row)) continue
      this.coldObserver?.unobserve(row)
      this.coldObserver?.observe(row)
    }
  }

  // Native find in Chromium already indexes the parked text. Select-all,
  // unlike find, needs the original selectable content across every page.
  private readonly onKey = (event: KeyboardEvent): void => {
    if (this.column === null) return
    if (event.key === 'Escape' && this.finding) {
      this.resumeParking()
      return
    }
    if ((!event.ctrlKey && !event.metaKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === 'f' && 'onbeforematch' in this.column) return
    const target = event.target
    if (key !== 'f' && !(key === 'a' && target instanceof Element
      && (target === this.column.ownerDocument.body || this.column.contains(target))
      && !target.closest('input,textarea,[contenteditable="true"]'))) return
    this.finding = true
    this.findingScrollTop = this.scroller?.scrollTop ?? null
    flushSync(() => {
      for (const row of this.watched) if (pages.has(row)) warm(row)
    })
  }

  /** Bind the active presentation mode and invalidation callback for cached page heights. */
  configureLayout(mode: string, onInvalidated?: (signature: string) => void): void {
    this.onLayoutInvalidated = onInvalidated ?? null
    if (this.layoutMode === null) {
      this.layoutMode = mode
      if (this.column !== null && this.column.isConnected) {
        this.layoutWidth = Math.round(this.column.clientWidth)
        this.layoutSignature = readLayoutSignature(this.column, mode)
      }
      return
    }
    const changed = mode !== this.layoutMode
    this.layoutMode = mode
    if (changed) this.checkLayout(true, false)
  }

  /** Read the current column width, font and presentation signature. */
  currentLayoutSignature(): string | null {
    return this.column === null ? null : readLayoutSignature(this.column, this.layoutMode ?? 'standard')
  }

  /** Invalidate all cached cold heights and wake parked pages so they re-measure under the new layout. */
  invalidateLayout(column: HTMLElement | null = this.column, sync = true): boolean {
    const targets = new Set<HTMLElement>(this.watched)
    if (column !== null) {
      for (const page of column.querySelectorAll<HTMLElement>('[data-chat-page][data-chat-parked], [data-chat-cold]')) {
        targets.add(page)
      }
    }
    const parked: HTMLElement[] = []
    for (const row of targets) {
      row.style.removeProperty(COLD_HEIGHT_PROPERTY)
      row.removeAttribute(COLD_ATTRIBUTE)
      if (pages.has(row) && row.hasAttribute('data-chat-parked')) parked.push(row)
    }
    if (parked.length > 0) {
      const wakeAll = (): void => { for (const row of parked) warm(row) }
      if (sync) flushSync(wakeAll)
      else wakeAll()
    }
    for (const row of this.watched) {
      this.coldObserver?.unobserve(row)
      this.coldObserver?.observe(row)
    }
    return parked.length > 0
  }

  /** Re-evaluate width, font, zoom and presentation mode; invalidate cold heights on change. */
  checkLayout(force = false, sync = true): void {
    if (this.column === null || !this.column.isConnected) return
    const width = Math.round(this.column.clientWidth)
    // Ignore transient zero widths when a background tab or hidden pane collapses.
    if (!force && width === 0 && this.layoutWidth > 0) return
    const next = readLayoutSignature(this.column, this.layoutMode ?? 'standard')
    if (this.layoutSignature === null) {
      this.layoutSignature = next
      this.layoutWidth = width
      return
    }
    if (next === this.layoutSignature) return
    this.layoutSignature = next
    this.layoutWidth = width
    this.onLayoutInvalidated?.(next)
    this.invalidateLayout(this.column, sync)
  }

  /**
   * Start marking rows of a column.
   * @param scroller - the scrollport the rows are measured against.
   * @param column - the Chat column; its flow anchor holds the rows as direct children.
   */
  attach(scroller: HTMLElement, column: HTMLElement): void {
    this.detach()
    if (typeof IntersectionObserver === 'undefined' || typeof MutationObserver === 'undefined') return
    this.scroller = scroller
    this.column = column
    this.layoutWidth = Math.round(column.clientWidth)
    this.layoutSignature = this.layoutMode === null ? null : readLayoutSignature(column, this.layoutMode)
    column.ownerDocument.addEventListener('keydown', this.onKey, true)
    column.ownerDocument.addEventListener('selectionchange', this.onSelection)
    column.ownerDocument.addEventListener('pointerdown', this.onPointerDown, { passive: true, capture: true })
    column.ownerDocument.addEventListener('focusin', this.onFocusIn, true)
    column.addEventListener('beforematch', this.beforeMatch, true)
    scroller.addEventListener('scroll', this.onFindingScroll, { passive: true })
    column.ownerDocument.defaultView?.addEventListener('resize', this.onWindowResize)
    this.warmObserver = new IntersectionObserver((entries) => {
      const near = entries.filter(entry => entry.isIntersecting && this.watched.has(entry.target as HTMLElement)
        && entry.target.hasAttribute(COLD_ATTRIBUTE))
      const restore = () => { for (const entry of near) warm(entry.target) }
      if (near.some(entry => pages.has(entry.target))) {
        const matches = near.map(entry => selectedMatch(entry.target as HTMLElement))
        flushSync(restore)
        for (const match of matches) match?.()
      } else restore()
    }, { root: scroller, rootMargin: WARM_MARGIN })
    this.coldObserver = new IntersectionObserver((entries) => {
      // Reads first, then writes: resolving a padding forces layout, and a write between two reads would force it again
      // for every row (the first callback of a session carries every row; this cost 360 ms when it interleaved them).
      const planned: Array<readonly [HTMLElement, number]> = []
      for (const entry of entries) {
        if (entry.isIntersecting) continue
        const row = entry.target as HTMLElement
        if (!this.watched.has(row)) continue
        const height = this.contentHeight(row, entry.boundingClientRect.height)
        if (height !== null) planned.push([row, height])
      }
      for (const [row, height] of planned) this.park(row, height)
      for (const [row, height] of planned) {
        if (height > 0) row.style.setProperty(COLD_HEIGHT_PROPERTY, `${String(height)}px`)
        row.setAttribute(COLD_ATTRIBUTE, '')
      }
    }, { root: scroller, rootMargin: COLD_MARGIN })
    this.mutations = new MutationObserver((records) => {
      if (records.some(record => record.target === column) && this.flow() !== this.anchor) {
        this.bindFlow()
        return
      }
      // The flow is a flat list. Appending a streaming row must not enumerate the transcript.
      for (const record of records) {
        if (record.target !== this.anchor) continue
        for (const node of record.removedNodes) {
          if (node instanceof HTMLElement && node.parentElement !== this.anchor) this.forget(node)
        }
        for (const node of record.addedNodes) if (node.parentElement === this.anchor) this.watch(node)
      }
    })
    this.bindFlow()
  }

  /** Stop marking, and give every row back to normal layout. */
  detach(): void {
    this.column?.ownerDocument.removeEventListener('keydown', this.onKey, true)
    this.column?.ownerDocument.removeEventListener('selectionchange', this.onSelection)
    this.column?.ownerDocument.removeEventListener('pointerdown', this.onPointerDown, true)
    this.column?.ownerDocument.removeEventListener('focusin', this.onFocusIn, true)
    this.column?.removeEventListener('beforematch', this.beforeMatch, true)
    this.scroller?.removeEventListener('scroll', this.onFindingScroll)
    this.column?.ownerDocument.defaultView?.removeEventListener('resize', this.onWindowResize)
    this.finding = false
    this.findingScrollTop = null
    this.layoutSignature = null
    this.layoutWidth = 0
    this.warmObserver?.disconnect()
    this.coldObserver?.disconnect()
    this.mutations?.disconnect()
    this.warmObserver = null
    this.coldObserver = null
    this.mutations = null
    this.scroller = null
    this.column = null
    this.anchor = null
    for (const row of this.watched) this.forget(row)
  }

  /** The anchor that holds the rows; the column itself when the flow slot renders no anchor. */
  private flow(): Element | null {
    return this.column?.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? this.column
  }

  /** Replacing the slot also retires both observers' references to its children. */
  private bindFlow(): void {
    const flow = this.flow()
    if (flow === null || this.column === null) return
    this.mutations?.disconnect()
    for (const row of this.watched) this.forget(row)
    this.anchor = flow
    this.mutations?.observe(this.column, { childList: true })
    if (flow !== this.column) this.mutations?.observe(flow, { childList: true })
    for (const row of flow.children) this.watch(row)
  }

  private watch(row: Node): void {
    if (!(row instanceof HTMLElement) || this.watched.has(row)) return
    if (!row.hasAttribute('data-chat-flow-key') && !row.hasAttribute('data-chat-page')) return
    this.watched.add(row)
    this.warmObserver?.observe(row)
    this.coldObserver?.observe(row)
  }

  private forget(node: HTMLElement): void {
    if (!this.watched.delete(node)) return
    this.warmObserver?.unobserve(node)
    this.coldObserver?.unobserve(node)
    node.removeAttribute(COLD_ATTRIBUTE)
    node.style.removeProperty(COLD_HEIGHT_PROPERTY)
  }

  /**
   * The content-box height to remember for a row that is about to go cold, or null while it must stay warm. Reads only.
   * The intrinsic size stands in for the content box, so padding and borders come off the border-box height. Heights
   * are layout units (1/64 px) and are kept whole: a rounded copy would drift the transcript by a fraction per row.
   * @param row - a row beyond the cold margin.
   * @param height - the row's measured border-box height.
   * @returns the height to remember (zero or less writes none), or null for a row that stays warm.
   */
  private contentHeight(row: HTMLElement, height: number): number | null {
    if (row.hasAttribute(COLD_ATTRIBUTE) || !row.isConnected || row.hidden) return null
    if (row.hasAttribute('data-chat-page') && (this.finding || !row.hasAttribute('data-chat-end'))) return null
    // A fold in progress and the reader's focus both need the row laid out.
    if (row.hasAttribute('data-chat-motion') || row.contains(row.ownerDocument.activeElement)) return null
    if (!pages.has(row)) {
      let following = 0
      for (let next = row.nextElementSibling; next !== null && following < WARM_TAIL; next = next.nextElementSibling) following++
      if (following < WARM_TAIL) return null
    }
    const style = getComputedStyle(row)
    const frame = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
      .reduce((sum, property) => sum + (Number.parseFloat(style[property as 'paddingTop']) || 0), 0)
    return height - frame
  }

  /** Snapshot searchable text before the first style write in the batch. */
  private park(row: HTMLElement, height: number): void {
    const page = pages.get(row)
    if (page !== undefined) {
      if (this.finding) return
      const selection = row.ownerDocument.getSelection()
      if (selection !== null && !selection.isCollapsed && selection.containsNode(row, true)) return
      // Disclosures, editors and interactive embeds own local state that must
      // survive a trip offscreen. Leave these pages in the layout-only path.
      if (height > 0 && !row.querySelector(PARK_BLOCKER_SELECTOR)) page.sleep(height)
    }
  }
}
