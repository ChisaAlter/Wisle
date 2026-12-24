/**
 * Fenwick-tree backed TranscriptViewport virtualizer hook.
 *
 * Computes bounded visible slices with screen overscan (visible rows are never
 * trimmed by the mount budget), calibrates actual block heights via a single
 * shared ResizeObserver (zero getComputedStyle / zero mount-time synchronous
 * clientHeight reads), and compensates anchor drift on prepend or above-viewport
 * expansion (<= 2px).
 */
import { useCallback, useInsertionEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react'
import { flushSync } from 'react-dom'
import type {
  ConversationGroupData, ConversationGroupedView, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import {
  DEFAULT_ESTIMATED_BLOCK_HEIGHT, DEFAULT_OVERSCAN_SCREENS,
  INITIAL_SWITCH_MAX_MOUNTED_BLOCKS, INITIAL_SWITCH_OVERSCAN_SCREENS,
  STEADY_MAX_MOUNTED_BLOCKS,
  SessionHeightMemory, TranscriptHeightIndex, type VisibleWindow,
} from './height-index.ts'
import { estimateEntryHeight } from './document-text-index.ts'
import { chatRenderKey } from './render-entry.ts'
import type { ChatViewport } from './use-chat-viewport.ts'

/** Shared cross-session pure-number height cache (zero DOM, zero ReactNode, zero text). */
const sessionHeightMemory = new SessionHeightMemory()

export interface UseTranscriptVirtualizerOptions {
  readonly sessionId: string
  readonly entries: readonly RenderEntry[]
  /** Render keys of the rows a folded Turn hides; they take no height, mounted or not. */
  readonly foldedRows?: ReadonlySet<string>
  readonly nodeStore: ChatNodeStore
  readonly groupedView: ConversationGroupedView<ConversationGroupData<'chat'>> | undefined
  readonly layoutMode: string
  readonly followingTail: boolean
  readonly initialAnchorKey?: string | null
  readonly viewport: ChatViewport
  readonly maxMountedBlocks?: number
  readonly overscanScreens?: number
}

export interface TranscriptVirtualizerHandle {
  readonly window: VisibleWindow
  readonly index: TranscriptHeightIndex
  /** Ensure a target entry index is mounted inside the bounded window and return its Fenwick top offset. */
  readonly revealIndex: (entryIndex: number, alignTo?: 'top' | 'center', sync?: boolean) => number | null
  /** Ensure the first entry matching a flowKey / anchorKey / nodeKey is mounted. */
  readonly revealKey: (key: string, alignTo?: 'top' | 'center') => number | null
  /** Ensure the first entry belonging to a given turn is mounted. */
  readonly revealTurn: (turn: number, preferAnchorKey?: string) => number | null
  /** Resolve the turn corresponding to a pixel scroll offset in O(log M). */
  readonly turnAtOffset: (offset: number) => number | null
  /** Notify virtualizer of a scrollTop change without forcing layout reads. */
  readonly onScrollTop: (scrollTop: number, fromReader?: boolean) => void
  /** Notify virtualizer of ResizeObserver viewport/column geometry changes. */
  readonly onViewportResize: (viewportHeight: number, columnWidth: number) => void
  /** Notify virtualizer of ResizeObserver measured block heights from the single viewport observer. */
  readonly onBlocksResize: (measurements: readonly { readonly flowKey: string; readonly height: number }[]) => void
  /** Clear any temporary pinned target index (e.g. after reader scrolls away). */
  readonly clearPin: () => void
  /** Resume following the tail after a landing at the real floor. */
  readonly onTailLanding: () => void
  /** An absolute alignment just used the mounted rows' real layout, including rows not measured yet. */
  readonly onAnchorAligned: () => void
  /** Whether the scroll floor still rests on rows this view has not measured. */
  readonly floorEstimated: () => boolean
  /** Apply any pending relative prepend scroll compensation once. */
  readonly settlePrepend: () => void
}

const NO_ROWS: ReadonlySet<string> = new Set()

/** Rows below the reading line considered when a change rewrote the first of them. */
const READING_ANCHOR_CANDIDATES = 16

/** Scroll distance absorbed without remounting boundary rows; well above one flow gap and below any overscan. */
const WINDOW_SETTLE_PX = 48

function sameWindow(a: VisibleWindow, b: VisibleWindow): boolean {
  return a.start === b.start
    && a.end === b.end
    && Math.abs(a.topSpacer - b.topSpacer) < 0.5
    && Math.abs(a.bottomSpacer - b.bottomSpacer) < 0.5
    && a.virtualized === b.virtualized
}

function entryFlowKey(entry: RenderEntry): string {
  if (entry.kind === 'group') return entry.key
  return entry.groupPart === undefined || entry.groupPart === 'response'
    ? entry.key
    : JSON.stringify([entry.key, entry.groupPart])
}

function entryTurn(
  entry: RenderEntry,
  nodeStore: ChatNodeStore,
  groupedView: ConversationGroupedView<ConversationGroupData<'chat'>> | undefined,
): number | undefined {
  if (entry.kind === 'group') {
    const group = groupedView?.groupSource(entry.key)?.getSnapshot()
    if (group?.data.turn !== undefined) return group.data.turn
    const firstKey = group?.members[0]?.key
    const loc = firstKey === undefined ? undefined : nodeStore.get(firstKey)?.location
    return loc?.kind === 'turn' || loc?.kind === 'step' ? loc.turn.turn : undefined
  }
  const loc = nodeStore.get(entry.key)?.location
  return loc?.kind === 'turn' || loc?.kind === 'step' ? loc.turn.turn : undefined
}

export function useTranscriptVirtualizer({
  sessionId, entries, foldedRows = NO_ROWS, nodeStore, groupedView, layoutMode, followingTail, initialAnchorKey, viewport,
  maxMountedBlocks,
  overscanScreens,
}: UseTranscriptVirtualizerOptions): TranscriptVirtualizerHandle {
  const heightIndexRef = useRef<TranscriptHeightIndex | null>(null)
  const sessionRef = useRef<string>(sessionId)
  const layoutModeRef = useRef<string>(layoutMode)
  const widthBucketRef = useRef<number>(0)
  const viewportHeightRef = useRef<number>(0)
  const scrollTopRef = useRef<number>(0)
  const pinnedIndexRef = useRef<number | null>(null)
  /** Tight initial window on open/switch (<= 14 blocks, 0.2 screen overscan) until the reader scrolls. */
  const scrollExpandedRef = useRef<boolean>(false)
  /** Once the reader scrolls manually, followingTail must not override the real scrollTop. */
  const readerPositionedRef = useRef<boolean>(false)
  const pendingPrependRef = useRef(0)
  /** Rows measured from the DOM by this view; heights cached from an earlier view do not count. */
  const observedRowsRef = useRef<Set<string>>(new Set())
  /** Unobserved rows whose real layout an anchor alignment already used; their first measurement moves nothing. */
  const alignedRowsRef = useRef<Set<string>>(new Set())
  /** Rows placed by an estimated prepend shift that native anchoring did not see; their first measurement corrects it. */
  const estimatedShiftRowsRef = useRef<Set<string>>(new Set())
  /** Margin above each measured row. Indexed heights include it, so index offsets match the scroller's layout. */
  const rowGapsRef = useRef<Map<string, number>>(new Map())
  /** Heights and margins measured under each layout mode, so returning to a mode restores its scroll range. */
  const modeLayoutsRef = useRef<Map<string, {
    readonly heights: ReadonlyMap<string, number>
    readonly gaps: ReadonlyMap<string, number>
  }>>(new Map())
  const visibleWindowRef = useRef<VisibleWindow | null>(null)
  const foldedRowsRef = useRef(foldedRows)
  /** Height each folded row had while its Turn was open. */
  const openHeightsRef = useRef<Map<string, number>>(new Map())
  /**
   * Rows kept mounted while a fold batch moves their boxes and the scroller on its own clock. `top` is where the
   * reading line lands once the closing rows are gone.
   */
  const foldWindowRef = useRef<{
    readonly startKey: string
    readonly endKey: string
    readonly tail: boolean
    readonly top: number
    /** Screen position of the last mounted row before the rows above were added. */
    anchorTop: number | null
  } | null>(null)
  const foldIdleRef = useRef<(() => void) | null>(null)
  const followingTailRef = useRef<boolean>(followingTail)
  followingTailRef.current = followingTail
  const following = useCallback((): boolean => followingTailRef.current && !readerPositionedRef.current, [])

  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const nodeStoreRef = useRef(nodeStore)
  nodeStoreRef.current = nodeStore
  const groupedViewRef = useRef(groupedView)
  groupedViewRef.current = groupedView

  if (heightIndexRef.current === null || sessionRef.current !== sessionId) {
    if (heightIndexRef.current !== null && sessionRef.current !== sessionId) {
      sessionHeightMemory.save(
        sessionRef.current,
        layoutModeRef.current,
        widthBucketRef.current,
        heightIndexRef.current.exportMeasuredHeights(),
      )
    }
    sessionRef.current = sessionId
    layoutModeRef.current = layoutMode
    const cached = sessionHeightMemory.read(sessionId, layoutMode, widthBucketRef.current)
    // The session may return with a Turn folded that was open when these heights were measured.
    heightIndexRef.current = new TranscriptHeightIndex(cached === undefined ? undefined
      : new Map([...cached].map(([key, height]) => [key, foldedRows.has(key) ? 0 : height])))
    pinnedIndexRef.current = null
    scrollTopRef.current = 0
    scrollExpandedRef.current = false
    readerPositionedRef.current = false
    pendingPrependRef.current = 0
    observedRowsRef.current = new Set()
    alignedRowsRef.current = new Set()
    estimatedShiftRowsRef.current = new Set()
    rowGapsRef.current = new Map()
    modeLayoutsRef.current = new Map()
    foldedRowsRef.current = foldedRows
    openHeightsRef.current = new Map()
    foldWindowRef.current = null
  }
  const heightIndex = heightIndexRef.current

  // Build stable key arrays and flowKey -> index map in O(M) without touching DOM.
  const { entryKeys, flowKeyToIndex } = useMemo(() => {
    const keys: string[] = new Array(entries.length)
    const flowMap = new Map<string, number>()
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const renderKey = chatRenderKey(entry)
      keys[i] = renderKey
      const fKey = entryFlowKey(entry)
      flowMap.set(fKey, i)
      if (entry.kind === 'node' && !flowMap.has(entry.key)) {
        flowMap.set(entry.key, i)
      }
      if (entry.kind === 'group') {
        flowMap.set(`group:${entry.key}`, i)
      }
    }
    return { entryKeys: keys, flowKeyToIndex: flowMap }
  }, [entries])

  const flowKeyToIndexRef = useRef(flowKeyToIndex)
  flowKeyToIndexRef.current = flowKeyToIndex

  // Apply a saved mid-transcript reading anchor ONCE per session (on initial mount/switch)
  // when virtualization is actually active, so the target block mounts on frame 1 with 0 flushSync.
  const initialAnchorAppliedSessionRef = useRef<string | null>(null)
  if (initialAnchorAppliedSessionRef.current !== sessionId) {
    if (entries.length > 0) {
      initialAnchorAppliedSessionRef.current = sessionId
      if (initialAnchorKey != null && entries.length > INITIAL_SWITCH_MAX_MOUNTED_BLOCKS) {
        const targetIdx = flowKeyToIndex.get(initialAnchorKey)
        if (targetIdx !== undefined) {
          pinnedIndexRef.current = targetIdx
        }
      }
    }
  }

  // Synchronize height index with entries synchronously during render (pure math; only a prepend reads scrollTop).
  // Callers that allocate fresh wrapper arrays with identical keys keep the existing index entries.
  const syncResult = useMemo(() => {
    const pinnedKey = pinnedIndexRef.current === null ? undefined : heightIndex.keyAt(pinnedIndexRef.current)
    const reading = heightIndex.findIndexAtOffset(scrollTopRef.current)
    const anchors = Array.from({ length: Math.min(READING_ANCHOR_CANDIDATES, heightIndex.length - reading) }, (_, step) => ({
      key: heightIndex.keyAt(reading + step)!, index: reading + step, offset: heightIndex.offsetOf(reading + step),
    }))
    const synced = heightIndex.syncKeys(entryKeys, (key, idx) => {
      const entry = entries[idx]
      if (entry === undefined) return DEFAULT_ESTIMATED_BLOCK_HEIGHT
      return foldedRows.has(key) ? 0 : estimateEntryHeight(entry, nodeStore, groupedView)
    })
    if (pinnedKey !== undefined) {
      const moved = heightIndex.indexOfKey(pinnedKey)
      if (moved >= 0) pinnedIndexRef.current = moved
    }
    // An older page that ends inside a Turn also rewrites that Turn's rows, so the previous keys are no longer an
    // exact suffix. The rows being read still moved down by everything placed above them.
    const anchor = synced.kind === 'replace' ? anchors.find(({ key }) => heightIndex.indexOfKey(key) >= 0) : undefined
    const res = anchor !== undefined && heightIndex.indexOfKey(anchor.key) > anchor.index
      ? {
          ...synced, kind: 'prepend' as const,
          prependedCount: heightIndex.indexOfKey(anchor.key) - anchor.index,
          prependedHeight: Math.max(0, heightIndex.offsetOf(heightIndex.indexOfKey(anchor.key)) - anchor.offset),
        }
      : synced
    if (res.changed && res.kind === 'prepend' && res.prependedHeight > 0 && !following()) {
      // The last scroll event may still be undelivered. Rows are not committed yet, so this read is the true base.
      const base = pendingPrependRef.current === 0 ? viewport.currentScrollTop() : null
      scrollTopRef.current = (base ?? scrollTopRef.current) + res.prependedHeight
      pendingPrependRef.current += res.prependedHeight
    }
    return res
  }, [heightIndex, entryKeys, entries, foldedRows, nodeStore, groupedView, following, viewport])

  // A Turn that folds or opens changes the height of its unmounted rows too, and nothing observes those. Mounted
  // rows keep reporting their own transition.
  const foldShift = useMemo(() => {
    const previous = foldedRowsRef.current
    foldedRowsRef.current = foldedRows
    // A mode change rebuilds every height below.
    if (previous === foldedRows || layoutModeRef.current !== layoutMode) return 0
    const mounted = visibleWindowRef.current
    let above = 0
    for (const [index, key] of entryKeys.entries()) {
      const folded = foldedRows.has(key)
      if (folded === previous.has(key)) continue
      const height = heightIndex.heightOf(index)
      if (folded && height > 0) openHeightsRef.current.set(key, height)
      if (mounted === null || (index >= mounted.start && index < mounted.end)) continue
      const delta = heightIndex.updateHeight(index, folded ? 0
        : openHeightsRef.current.get(key) ?? estimateEntryHeight(entries[index]!, nodeStore, groupedView))
      if (index < mounted.start) above += delta
    }
    if (above === 0) return 0
    const base = pendingPrependRef.current === 0 ? viewport.currentScrollTop() : null
    scrollTopRef.current = Math.max(0, (base ?? scrollTopRef.current) + above)
    pendingPrependRef.current += above
    return above
  }, [heightIndex, entryKeys, entries, foldedRows, layoutMode, nodeStore, groupedView, viewport])

  const entryKeysRef = useRef(entryKeys)
  entryKeysRef.current = entryKeys
  /** Last chosen slice and the scrollTop it was chosen for. */
  const settledWindowRef = useRef<{
    readonly keys: readonly string[]
    readonly scrollTop: number
    readonly window: VisibleWindow
  } | null>(null)
  /** Rows a measurement batch must keep mounted until the scroll position it leads to arrives. */
  const retainedRowsRef = useRef<{ readonly keys: readonly string[]; readonly start: number; readonly end: number } | null>(null)
  const coversViewport = useCallback((candidate: VisibleWindow): boolean => {
    const top = scrollTopRef.current
    const bottom = Math.min(top + viewportHeightRef.current, heightIndex.totalHeight)
    return candidate.start <= heightIndex.leadIndexAt(top) && heightIndex.offsetOf(candidate.end) >= bottom
  }, [heightIndex])

  // The first mounted row has no margin of its own; its spacer supplies the known gap.
  const withLeadGap = useCallback((next: VisibleWindow): VisibleWindow => {
    const lead = next.start > 0 ? entriesRef.current[next.start] : undefined
    const gap = lead === undefined ? 0 : rowGapsRef.current.get(entryFlowKey(lead)) ?? 0
    return gap === 0 ? next : { ...next, topSpacer: next.topSpacer + gap }
  }, [])

  /** Record row margins from settled layout; returns whether any indexed height changed. */
  const syncRowGaps = useCallback((): boolean => {
    let changed = false
    for (const [flowKey, gap] of viewport.virtualBlockGaps()) {
      const known = rowGapsRef.current.get(flowKey) ?? 0
      // Offsets are rounded to whole pixels.
      if (Math.abs(gap - known) <= 1) continue
      rowGapsRef.current.set(flowKey, gap)
      const index = flowKeyToIndexRef.current.get(flowKey)
      if (index === undefined || !observedRowsRef.current.has(flowKey)) continue
      heightIndex.updateHeight(index, Math.max(0, heightIndex.heightOf(index) + gap - known))
      changed = true
    }
    return changed
  }, [heightIndex, viewport])

  const computeWindow = useCallback((): VisibleWindow => {
    const pinned = pinnedIndexRef.current
    const fold = foldWindowRef.current
    if (fold !== null) {
      const start = heightIndex.indexOfKey(fold.startKey)
      const end = fold.tail ? heightIndex.length : heightIndex.indexOfKey(fold.endKey) + 1
      if (start >= 0 && end > start) {
        const landing = heightIndex.computeVisibleRange({
          scrollTop: fold.top, viewportHeight: viewportHeightRef.current, overscanScreens: DEFAULT_OVERSCAN_SCREENS,
        })
        return withLeadGap(heightIndex.windowOf(Math.min(start, landing.start), Math.max(end, landing.end)))
      }
      foldWindowRef.current = null
    }
    const expanded = scrollExpandedRef.current
    const effectiveMaxBlocks = maxMountedBlocks
      ?? (expanded ? STEADY_MAX_MOUNTED_BLOCKS : INITIAL_SWITCH_MAX_MOUNTED_BLOCKS)
    const effectiveOverscan = overscanScreens
      ?? (expanded ? DEFAULT_OVERSCAN_SCREENS : INITIAL_SWITCH_OVERSCAN_SCREENS)
    // Unmeasured rows and margins are estimates, so mounting a boundary row can shift native anchoring by a few
    // pixels and ask for the opposite window. Keep a slice that still covers the viewport within that range.
    const settled = settledWindowRef.current
    if (settled !== null && settled.keys === entryKeysRef.current && !following()
      && Math.abs(scrollTopRef.current - settled.scrollTop) <= WINDOW_SETTLE_PX
      && settled.window.virtualized && (pinned === null || (pinned >= settled.window.start && pinned < settled.window.end))
      && settled.window.end <= heightIndex.length && coversViewport(settled.window)) {
      return withLeadGap(heightIndex.windowOf(settled.window.start, settled.window.end))
    }
    const range = heightIndex.computeVisibleRange({
      scrollTop: scrollTopRef.current,
      viewportHeight: viewportHeightRef.current,
      followingTail: pinned === null && following(),
      overscanScreens: effectiveOverscan,
      maxMountedBlocks: effectiveMaxBlocks,
      pinnedIndex: pinned,
    })
    const retained = retainedRowsRef.current
    return withLeadGap(retained !== null && retained.keys === entryKeysRef.current && range.virtualized && !following()
      && (retained.start < range.start || retained.end > range.end)
      ? heightIndex.windowOf(Math.min(retained.start, range.start), Math.max(retained.end, range.end))
      : range)
  }, [heightIndex, overscanScreens, maxMountedBlocks, following, coversViewport, withLeadGap])

  const [, forceRender] = useReducer((count: number) => count + 1, 0)
  const computedWindow = computeWindow()
  const window = visibleWindowRef.current !== null && sameWindow(visibleWindowRef.current, computedWindow)
    ? visibleWindowRef.current
    : computedWindow
  visibleWindowRef.current = window
  const settledWindow = settledWindowRef.current
  if (settledWindow === null || settledWindow.keys !== entryKeys
    || settledWindow.window.start !== window.start || settledWindow.window.end !== window.end) {
    settledWindowRef.current = { keys: entryKeys, scrollTop: scrollTopRef.current, window }
  }

  const commitWindow = useCallback((sync = false) => {
    const next = computeWindow()
    if (visibleWindowRef.current !== null && sameWindow(visibleWindowRef.current, next)) return
    if (sync) {
      flushSync(() => { forceRender() })
    } else {
      forceRender()
    }
  }, [computeWindow])

  const unobservedMountedRows = useCallback((): Set<string> => {
    const mounted = visibleWindowRef.current
    return new Set(mounted === null ? [] : entriesRef.current.slice(mounted.start, mounted.end)
      .map(entryFlowKey).filter(flowKey => !observedRowsRef.current.has(flowKey)))
  }, [])

  /** Read mounted rows whose ResizeObserver delivery is still ahead, without moving the scroller. */
  const measureUnobservedRows = useCallback((): void => {
    const unmeasured = unobservedMountedRows()
    if (unmeasured.size === 0) return
    syncRowGaps()
    for (const { flowKey, height } of viewport.measureVirtualBlocks(unmeasured)) {
      const index = flowKeyToIndexRef.current.get(flowKey)
      if (index === undefined) continue
      // A closing box is on its way to zero height, which the index already holds.
      if (foldWindowRef.current !== null && foldedRowsRef.current.has(entryKeysRef.current[index]!)) continue
      heightIndex.updateHeight(index, height === 0 ? 0 : height + (rowGapsRef.current.get(flowKey) ?? 0))
      observedRowsRef.current.add(flowKey)
    }
  }, [heightIndex, viewport, unobservedMountedRows, syncRowGaps])

  const settlePrepend = useCallback(() => {
    const pending = pendingPrependRef.current
    if (pending === 0) return
    pendingPrependRef.current = 0
    const base = scrollTopRef.current - pending
    const actual = viewport.currentScrollTop()
    // Reading scrollTop flushes layout, and native anchoring has already moved the scroller by then when
    // the old rows stayed mounted above a nonzero offset. Adding the estimate again would shift it twice.
    // Without anchoring, any movement is the browser clamping to a floor that shrank.
    const clamped = actual !== null && !viewport.nativelyAnchored ? actual - base : 0
    const anchored = actual !== null && clamped === 0 && (actual - base) * Math.sign(pending) > Math.abs(pending) / 2
    if (visibleWindowRef.current?.virtualized === true && !anchored) {
      viewport.compensateVirtualOffset(pending - clamped)
      estimatedShiftRowsRef.current = unobservedMountedRows()
      scrollTopRef.current = viewport.currentScrollTop() ?? scrollTopRef.current
    } else {
      scrollTopRef.current = actual ?? Math.max(0, base)
    }
  }, [viewport, unobservedMountedRows])

  // Rows read layout in their own layout effects, so the hold starts while the commit still mutates the DOM.
  useInsertionEffect(() => { viewport.holdLeadRow() }, [viewport, window.start, window.virtualized])
  useLayoutEffect(() => { viewport.releaseLeadRow() }, [viewport, window.start, window.virtualized])

  // Fallback relative compensation when no content-commit bridge settled the prepend first.
  useLayoutEffect(() => {
    if (syncResult.kind === 'prepend' && syncResult.prependedHeight > 0 && !following()) {
      settlePrepend()
    }
  }, [syncResult, following, settlePrepend])

  // Unmounted folded rows left the layout with this commit; keep the rows on screen in place before the fold batch
  // measures them, and mount what the batch will uncover.
  useLayoutEffect(() => {
    if (foldShift !== 0) settlePrepend()
    const mounted = visibleWindowRef.current
    if (!viewport.folding || mounted?.virtualized !== true) return
    const top = viewport.currentScrollTop() ?? scrollTopRef.current
    let landing = top
    let closing = false
    for (let index = mounted.start; index < mounted.end; index++) {
      const height = heightIndex.heightOf(index)
      if (height === 0 || !foldedRows.has(entryKeysRef.current[index]!)) continue
      closing = true
      landing -= Math.min(height, Math.max(0, top - heightIndex.offsetOf(index)))
    }
    if (!closing) return
    for (let index = mounted.start; index < mounted.end; index++) {
      if (foldedRows.has(entryKeysRef.current[index]!)) heightIndex.updateHeight(index, 0)
    }
    foldWindowRef.current = {
      startKey: entryKeysRef.current[mounted.start]!, endKey: entryKeysRef.current[mounted.end - 1]!,
      tail: mounted.end === entryKeysRef.current.length, top: Math.max(0, landing),
      anchorTop: viewport.rowTop(entryFlowKey(entriesRef.current[mounted.end - 1]!)),
    }
    commitWindow()
    // One subscription outlives later fold changes: they can re-run this effect before the rows come to rest.
    foldIdleRef.current ??= viewport.onFoldIdle(() => {
      foldIdleRef.current = null
      foldWindowRef.current = null
      scrollTopRef.current = viewport.currentScrollTop() ?? scrollTopRef.current
      commitWindow()
    })
  }, [foldShift, foldedRows, settlePrepend, heightIndex, viewport, commitWindow])
  useLayoutEffect(() => () => {
    foldIdleRef.current?.()
    foldIdleRef.current = null
    foldWindowRef.current = null
  }, [viewport, commitWindow])

  // Native anchoring is off while rows fold, so rows this view mounts above the reader are placed here.
  useLayoutEffect(() => {
    const fold = foldWindowRef.current
    if (fold === null) return
    const reader = heightIndex.indexOfKey(fold.startKey)
    if (reader < 0) return
    // A row can have changed since it was last on screen: the message that stops being the latest gets shorter.
    for (const entry of entriesRef.current.slice(window.start, reader)) observedRowsRef.current.delete(entryFlowKey(entry))
    viewport.syncVirtualBlockObservation(true)
    measureUnobservedRows()
    const end = heightIndex.indexOfKey(fold.endKey)
    const top = fold.anchorTop === null || end < 0 ? null : viewport.rowTop(entryFlowKey(entriesRef.current[end]!))
    if (top === null) return
    viewport.compensateVirtualOffset(top - fold.anchorTop!)
    fold.anchorTop = viewport.rowTop(entryFlowKey(entriesRef.current[end]!))
    scrollTopRef.current = viewport.currentScrollTop() ?? scrollTopRef.current
  }, [window.start, heightIndex, viewport, measureUnobservedRows])

  // Invalidate measured heights when presentation layoutMode changes.
  useLayoutEffect(() => {
    if (layoutModeRef.current === layoutMode) return
    const modes = modeLayoutsRef.current
    modes.set(layoutModeRef.current, {
      heights: new Map([...modes.get(layoutModeRef.current)?.heights ?? [], ...heightIndex.exportMeasuredHeights()]),
      gaps: rowGapsRef.current,
    })
    layoutModeRef.current = layoutMode
    foldWindowRef.current = null
    const remembered = modes.get(layoutMode)
    rowGapsRef.current = new Map(remembered?.gaps)
    observedRowsRef.current = new Set()
    heightIndex.invalidateMeasurements((key, idx) => {
      if (foldedRowsRef.current.has(key)) return 0
      const known = remembered?.heights.get(key)
      if (known !== undefined && (known > 0 || !openHeightsRef.current.has(key))) return known
      const entry = entriesRef.current[idx]
      return entry === undefined
        ? DEFAULT_ESTIMATED_BLOCK_HEIGHT
        : estimateEntryHeight(entry, nodeStoreRef.current, groupedViewRef.current)
    })
    // Rows that look the same in both modes never report a resize.
    measureUnobservedRows()
    commitWindow(false)
  }, [layoutMode, heightIndex, commitWindow, measureUnobservedRows])

  // Save measured heights to bounded pure-number cache on unmount.
  useLayoutEffect(() => () => {
    sessionHeightMemory.save(
      sessionRef.current,
      layoutModeRef.current,
      widthBucketRef.current,
      heightIndex.exportMeasuredHeights(),
    )
  }, [heightIndex])

  // Calibrate measured block heights delivered by the viewport's single shared ResizeObserver.
  const onBlocksResize = useCallback((measurements: readonly { readonly flowKey: string; readonly height: number }[]) => {
    if (foldWindowRef.current !== null) {
      // The fold batch owns the scroller and its closing boxes; only heights that outlast it are recorded.
      for (const { flowKey, height } of measurements) {
        const index = flowKeyToIndexRef.current.get(flowKey)
        if (index === undefined || foldedRowsRef.current.has(entryKeysRef.current[index]!)) continue
        heightIndex.updateHeight(index, height === 0 ? 0 : height + (rowGapsRef.current.get(flowKey) ?? 0))
        observedRowsRef.current.add(flowKey)
      }
      return
    }
    let deltaAbove = 0
    let changedAny = false
    const anchorOffset = scrollTopRef.current
    const actual = viewport.currentScrollTop()
    const externallyMoved = actual !== null && Math.abs(actual - anchorOffset) >= 0.5
    if (externallyMoved) scrollTopRef.current = actual
    // Native anchoring has already used these rows' real layout, and its scroll event may precede this delivery.
    const nativelyAnchored = viewport.nativelyAnchored
    if (syncRowGaps()) changedAny = true
    for (const { flowKey, height: borderHeight } of measurements) {
      const idx = flowKeyToIndexRef.current.get(flowKey)
      if (idx === undefined) continue
      const settled = alignedRowsRef.current.has(flowKey)
        || (nativelyAnchored && !estimatedShiftRowsRef.current.has(flowKey))
      observedRowsRef.current.add(flowKey)
      const blockTop = heightIndex.offsetOf(idx)
      const oldHeight = heightIndex.heightOf(idx)
      const measured = borderHeight === 0 ? 0 : borderHeight + (rowGapsRef.current.get(flowKey) ?? 0)
      const delta = heightIndex.updateHeight(idx, measured)
      if (delta !== 0) {
        changedAny = true
        // Compensate blocks that were above the viewport before this batch's growth.
        if (!following() && !settled && blockTop + oldHeight <= anchorOffset + deltaAbove + 2) {
          deltaAbove += delta
        }
      }
    }
    alignedRowsRef.current = new Set()
    estimatedShiftRowsRef.current = new Set()
    if (!externallyMoved && Math.abs(deltaAbove) >= 0.5 && !following() && visibleWindowRef.current?.virtualized === true) {
      viewport.compensateVirtualOffset(deltaAbove)
      scrollTopRef.current = Math.max(0, scrollTopRef.current + deltaAbove)
    }
    const mounted = visibleWindowRef.current
    if (changedAny && mounted?.virtualized === true) {
      // Native anchoring may still be about to move the scroller by these heights, onto rows trimmed for the old
      // position. A measurement only adds rows; the next scroll delivery trims them.
      if (nativelyAnchored) retainedRowsRef.current = { keys: entryKeysRef.current, start: mounted.start, end: mounted.end }
      // Rows shorter than estimated can leave the viewport uncovered; fill it before this frame paints.
      commitWindow(!coversViewport(mounted))
    }
  }, [heightIndex, viewport, commitWindow, following, coversViewport, syncRowGaps])

  // Register currently mounted blocks on the viewport's single ResizeObserver only while virtualized (O(V), V <= 64).
  useLayoutEffect(() => {
    viewport.syncVirtualBlockObservation(window.virtualized)
    viewport.retainFocus()
  }, [viewport, window.virtualized, window.start, window.end, entries])

  const onScrollTop = useCallback((nextScrollTop: number, fromReader = true) => {
    scrollTopRef.current = Math.max(0, nextScrollTop)
    retainedRowsRef.current = null
    // Native anchoring moves the scroller by a new row's real height, and that scroll event can precede its
    // measurement. Choosing a window from the estimate would then unmount the rows on screen.
    if (viewport.nativelyAnchored && visibleWindowRef.current?.virtualized === true && estimatedShiftRowsRef.current.size === 0) {
      measureUnobservedRows()
    }
    if (fromReader) {
      scrollExpandedRef.current = true
      readerPositionedRef.current = true
      // Release a jump pin once its block leaves the reader's surrounding viewport band.
      if (pinnedIndexRef.current !== null && viewportHeightRef.current > 0) {
        const vh = viewportHeightRef.current
        const pinnedTop = heightIndex.offsetOf(pinnedIndexRef.current)
        const pinnedBottom = pinnedTop + heightIndex.heightOf(pinnedIndexRef.current)
        if (pinnedBottom < scrollTopRef.current - vh * 0.5 || pinnedTop > scrollTopRef.current + vh * 1.5) {
          pinnedIndexRef.current = null
        }
      }
    }
    const currentWindow = visibleWindowRef.current
    commitWindow(currentWindow !== null && currentWindow.virtualized && !coversViewport(currentWindow))
  }, [heightIndex, commitWindow, coversViewport, viewport, measureUnobservedRows])

  const onAnchorAligned = useCallback(() => {
    alignedRowsRef.current = unobservedMountedRows()
    estimatedShiftRowsRef.current = new Set()
  }, [unobservedMountedRows])

  const floorEstimated = useCallback((): boolean => {
    const mounted = visibleWindowRef.current
    if (mounted?.virtualized !== true) return false
    return mounted.end < entriesRef.current.length || entriesRef.current.slice(mounted.start, mounted.end)
      .some(entry => !observedRowsRef.current.has(entryFlowKey(entry)))
  }, [])

  const onTailLanding = useCallback(() => {
    readerPositionedRef.current = false
    pinnedIndexRef.current = null
    commitWindow(false)
  }, [commitWindow])

  const onViewportResize = useCallback((nextViewportHeight: number, nextColumnWidth: number) => {
    let shouldRecompute = false
    if (nextViewportHeight > 0 && Math.abs(nextViewportHeight - viewportHeightRef.current) >= 1) {
      viewportHeightRef.current = nextViewportHeight
      shouldRecompute = true
    }
    const nextBucket = nextColumnWidth > 0 ? Math.round(nextColumnWidth / 4) * 4 : 0
    if (nextBucket > 0 && widthBucketRef.current > 0 && nextBucket !== widthBucketRef.current) {
      widthBucketRef.current = nextBucket
      modeLayoutsRef.current = new Map()
      openHeightsRef.current = new Map()
      heightIndex.invalidateMeasurements((key, idx) => {
        if (foldedRowsRef.current.has(key)) return 0
        const entry = entriesRef.current[idx]
        return entry === undefined
          ? DEFAULT_ESTIMATED_BLOCK_HEIGHT
          : estimateEntryHeight(entry, nodeStoreRef.current, groupedViewRef.current)
      })
      shouldRecompute = true
    } else if (nextBucket > 0 && widthBucketRef.current === 0) {
      widthBucketRef.current = nextBucket
    }
    // A freshly restored window was sized without the real viewport; fill what it leaves bare before this frame paints.
    const mounted = visibleWindowRef.current
    if (shouldRecompute) commitWindow(mounted?.virtualized === true && !coversViewport(mounted))
  }, [heightIndex, commitWindow, coversViewport])

  const revealIndex = useCallback((entryIndex: number, alignTo: 'top' | 'center' = 'top', sync = true): number | null => {
    if (entryIndex < 0 || entryIndex >= entriesRef.current.length) return null
    pinnedIndexRef.current = entryIndex
    const offset = heightIndex.offsetOf(entryIndex)
    const blockHeight = heightIndex.heightOf(entryIndex)
    const vh = viewportHeightRef.current > 0 ? viewportHeightRef.current : 800
    const targetTop = alignTo === 'center'
      ? Math.max(0, offset - Math.max(0, (vh - blockHeight) / 2))
      : Math.max(0, offset - 24)
    scrollTopRef.current = targetTop
    retainedRowsRef.current = null
    commitWindow(sync)
    return targetTop
  }, [heightIndex, commitWindow])

  const revealKey = useCallback((key: string, alignTo: 'top' | 'center' = 'top'): number | null => {
    const idx = flowKeyToIndexRef.current.get(key)
    if (idx === undefined) return null
    return revealIndex(idx, alignTo)
  }, [revealIndex])

  const revealTurn = useCallback((turn: number, preferAnchorKey?: string): number | null => {
    if (preferAnchorKey !== undefined) {
      const direct = flowKeyToIndexRef.current.get(preferAnchorKey)
      if (direct !== undefined) return revealIndex(direct, 'top')
    }
    const list = entriesRef.current
    for (let i = 0; i < list.length; i++) {
      const t = entryTurn(list[i]!, nodeStoreRef.current, groupedViewRef.current)
      if (t !== undefined && t >= turn) {
        return revealIndex(i, 'top')
      }
    }
    return null
  }, [revealIndex])

  const turnAtOffset = useCallback((offset: number): number | null => {
    const list = entriesRef.current
    if (list.length === 0) return null
    const idx = heightIndex.findIndexAtOffset(offset)
    for (let i = idx; i >= 0; i--) {
      const t = entryTurn(list[i]!, nodeStoreRef.current, groupedViewRef.current)
      if (t !== undefined) return t
    }
    for (let i = idx + 1; i < list.length; i++) {
      const t = entryTurn(list[i]!, nodeStoreRef.current, groupedViewRef.current)
      if (t !== undefined) return t
    }
    return null
  }, [heightIndex])

  const clearPin = useCallback(() => {
    pinnedIndexRef.current = null
  }, [])

  return {
    window,
    index: heightIndex,
    revealIndex,
    revealKey,
    revealTurn,
    turnAtOffset,
    onScrollTop,
    onViewportResize,
    onBlocksResize,
    clearPin,
    onTailLanding,
    onAnchorAligned,
    floorEstimated,
    settlePrepend,
  }
}
