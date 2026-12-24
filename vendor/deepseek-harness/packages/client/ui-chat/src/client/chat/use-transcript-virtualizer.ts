/**
 * Fenwick-tree backed TranscriptViewport virtualizer hook.
 *
 * Chooses the bounded slice of rows to mount and the spacers that stand for the rest. Row extents are the only
 * layout facts it keeps, and the viewport's settled layout is their only source. The scroll position is held as a
 * row and a distance into it, so indexed heights can change without moving it. {@link ChatViewport} alone writes
 * the scroller and keeps visible content still when a new slice commits.
 */
import { useCallback, useInsertionEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react'
import { flushSync } from 'react-dom'
import type {
  ConversationGroupData, ConversationGroupedView, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatScrollPosition } from '../contract/slots.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import {
  DEFAULT_ESTIMATED_BLOCK_HEIGHT, DEFAULT_OVERSCAN_SCREENS,
  INITIAL_SWITCH_MAX_MOUNTED_BLOCKS, INITIAL_SWITCH_OVERSCAN_SCREENS,
  STEADY_MAX_MOUNTED_BLOCKS,
  SessionHeightMemory, TranscriptHeightIndex, type RowExtent, type VisibleWindow,
} from './height-index.ts'
import { estimateEntryHeight } from './document-text-index.ts'
import { chatRenderKey } from './render-entry.ts'
import type { ChatViewport } from './use-chat-viewport.ts'

/** Shared cross-session pure-number height cache (zero DOM, zero ReactNode, zero text). */
const sessionHeightMemory = new SessionHeightMemory()

/** Transcript rows and the viewport that lays them out. */
export interface UseTranscriptVirtualizerOptions {
  readonly sessionId: string
  readonly entries: readonly RenderEntry[]
  /** Render keys of the rows a folded Turn hides; they take no height, mounted or not. */
  readonly foldedRows?: ReadonlySet<string>
  readonly nodeStore: ChatNodeStore
  readonly groupedView: ConversationGroupedView<ConversationGroupData<'chat'>> | undefined
  readonly layoutMode: string
  /** Saved reading position; the first slice is chosen around it, or around the tail when there is none. */
  readonly initialPosition: ChatScrollPosition | null
  readonly viewport: ChatViewport
  readonly maxMountedBlocks?: number
  readonly overscanScreens?: number
}

/** The mounted slice, and the operations the viewport and document commands use to move it. */
export interface TranscriptVirtualizerHandle {
  readonly window: VisibleWindow
  readonly index: TranscriptHeightIndex
  /** Mount a target entry and return the transcript depth that shows it; `sync` commits it before returning. */
  readonly revealIndex: (entryIndex: number, alignTo?: 'top' | 'center', sync?: boolean) => number | null
  /** Mount the first entry matching a flowKey / anchorKey / nodeKey. */
  readonly revealKey: (key: string, alignTo?: 'top' | 'center') => number | null
  /** Mount the first entry belonging to a given turn. */
  readonly revealTurn: (turn: number, preferAnchorKey?: string) => number | null
  /** Resolve the turn at a transcript depth in O(log M). */
  readonly turnAtOffset: (offset: number) => number | null
  /** Adopt the scroller's current position after it moved. */
  readonly onScroll: (fromReader: boolean) => void
  /** Adopt settled layout; zero sizes mean unchanged. */
  readonly onLayout: (viewportHeight: number, columnWidth: number) => void
  /** Adopt the layout of a commit; returns whether that commit only changed the mounted slice. */
  readonly onCommit: () => boolean
  /** Commit a slice that covers the viewport before returning, when the mounted one does not. */
  readonly cover: () => void
  /** Whether a fold batch is closing mounted rows in this commit. */
  readonly isFolding: () => boolean
}

/** A place in the transcript: a row, and the distance scrolled past the top edge of its box. */
interface RowPosition {
  readonly key: string
  readonly into: number
}

const NO_ROWS: ReadonlySet<string> = new Set()

/** Extents to remember: a folded row keeps the one it had open, and is forgotten when it was never measured open. */
function openExtents(
  index: TranscriptHeightIndex, folded: ReadonlySet<string>, open: ReadonlyMap<string, RowExtent>,
): Map<string, RowExtent> {
  const extents = index.exportMeasuredHeights()
  for (const key of folded) {
    const extent = open.get(key)
    if (extent === undefined) extents.delete(key)
    else extents.set(key, extent)
  }
  return extents
}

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

/**
 * Choose the transcript rows to mount.
 * @param options - rows, saved position, and the owning viewport.
 * @returns the mounted slice and its operations.
 */
export function useTranscriptVirtualizer({
  sessionId, entries, foldedRows = NO_ROWS, nodeStore, groupedView, layoutMode, initialPosition, viewport,
  maxMountedBlocks,
  overscanScreens,
}: UseTranscriptVirtualizerOptions): TranscriptVirtualizerHandle {
  const heightIndexRef = useRef<TranscriptHeightIndex | null>(null)
  const sessionRef = useRef(sessionId)
  const layoutModeRef = useRef(layoutMode)
  const widthBucketRef = useRef(0)
  const viewportHeightRef = useRef(0)
  /** Current reading place; null until the first landing, or while the transcript has no rows. */
  const positionRef = useRef<RowPosition | null>(null)
  /** Whether the viewport reported a landing for this session; before that only the saved position is known. */
  const landedRef = useRef(false)
  /** Tight initial window on open/switch (<= 14 blocks, 0.2 screen overscan) until the reader scrolls. */
  const scrollExpandedRef = useRef(false)
  /** Rows measured under each other layout mode, so returning to a mode restores its scroll range. */
  const modeExtentsRef = useRef<Map<string, ReadonlyMap<string, RowExtent>>>(new Map())
  const renderedWindowRef = useRef<VisibleWindow | null>(null)
  const foldedRowsRef = useRef<ReadonlySet<string>>(NO_ROWS)
  /** Extent each folded row had while its Turn was open. */
  const openExtentsRef = useRef<Map<string, RowExtent>>(new Map())
  /** Mounted rows while a fold batch moves their boxes and the scroller on its own clock. */
  const foldRangeRef = useRef<{ readonly startKey: string; readonly endKey: string; readonly tail: boolean } | null>(null)
  const foldIdleRef = useRef<(() => void) | null>(null)
  /** A row was asked for and the scroller has not reached it, so a following reader is about to leave the tail. */
  const revealingRef = useRef(false)

  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const nodeStoreRef = useRef(nodeStore)
  nodeStoreRef.current = nodeStore
  const groupedViewRef = useRef(groupedView)
  groupedViewRef.current = groupedView
  const initialPositionRef = useRef(initialPosition)
  initialPositionRef.current = initialPosition

  if (heightIndexRef.current === null || sessionRef.current !== sessionId) {
    if (heightIndexRef.current !== null) {
      sessionHeightMemory.save(
        sessionRef.current, layoutModeRef.current, widthBucketRef.current,
        openExtents(heightIndexRef.current, foldedRowsRef.current, openExtentsRef.current),
      )
    }
    sessionRef.current = sessionId
    layoutModeRef.current = layoutMode
    heightIndexRef.current = new TranscriptHeightIndex(sessionHeightMemory.read(sessionId, layoutMode, widthBucketRef.current))
    positionRef.current = null
    landedRef.current = false
    revealingRef.current = false
    scrollExpandedRef.current = false
    modeExtentsRef.current = new Map()
    renderedWindowRef.current = null
    foldedRowsRef.current = NO_ROWS
    openExtentsRef.current = new Map()
    foldRangeRef.current = null
  }
  const heightIndex = heightIndexRef.current

  const following = useCallback((): boolean => (
    !revealingRef.current && (landedRef.current ? viewport.following : initialPositionRef.current === null)
  ), [viewport])

  // Build stable key arrays and flowKey -> index map in O(M) without touching DOM.
  const { entryKeys, flowKeyToIndex } = useMemo(() => {
    const keys: string[] = new Array(entries.length)
    const flowMap = new Map<string, number>()
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      keys[i] = chatRenderKey(entry)
      flowMap.set(entryFlowKey(entry), i)
      if (entry.kind === 'node' && !flowMap.has(entry.key)) flowMap.set(entry.key, i)
      if (entry.kind === 'group') flowMap.set(`group:${entry.key}`, i)
    }
    return { entryKeys: keys, flowKeyToIndex: flowMap }
  }, [entries])
  const entryKeysRef = useRef(entryKeys)
  entryKeysRef.current = entryKeys
  const flowKeyToIndexRef = useRef(flowKeyToIndex)
  flowKeyToIndexRef.current = flowKeyToIndex

  const estimate = useCallback((key: string, index: number): number => {
    const entry = entriesRef.current[index]
    if (entry === undefined) return DEFAULT_ESTIMATED_BLOCK_HEIGHT
    return foldedRowsRef.current.has(key) ? 0
      : estimateEntryHeight(entry, nodeStoreRef.current, groupedViewRef.current)
  }, [])

  // Bring the index up to date with this render before a slice is chosen: pure math, no DOM reads.
  // Callers that allocate fresh wrapper arrays with identical keys keep the existing index entries.
  useMemo(() => {
    const position = positionRef.current
    if (position !== null && heightIndex.indexOfKey(position.key) >= 0) {
      // An older page can rewrite the rows of the Turn it completes, including the one being read.
      const next = new Set(entryKeys)
      if (!next.has(position.key)) {
        const from = heightIndex.indexOfKey(position.key)
        const depth = heightIndex.rowTopOf(from) + position.into
        let nearest = from + 1
        while (nearest < heightIndex.length && !next.has(heightIndex.keyAt(nearest)!)) nearest++
        if (nearest >= heightIndex.length) {
          nearest = from - 1
          while (nearest >= 0 && !next.has(heightIndex.keyAt(nearest)!)) nearest--
        }
        const key = nearest < 0 ? undefined : heightIndex.keyAt(nearest)
        positionRef.current = key === undefined ? null : { key, into: depth - heightIndex.rowTopOf(nearest) }
      }
    }
    if (layoutModeRef.current !== layoutMode) {
      const modes = modeExtentsRef.current
      modes.set(layoutModeRef.current, new Map([
        ...modes.get(layoutModeRef.current) ?? [],
        ...openExtents(heightIndex, foldedRowsRef.current, openExtentsRef.current),
      ]))
      layoutModeRef.current = layoutMode
      openExtentsRef.current = new Map()
      foldRangeRef.current = null
      foldedRowsRef.current = NO_ROWS
      heightIndex.invalidateMeasurements(estimate, modes.get(layoutMode))
    }
    heightIndex.syncKeys(entryKeys, estimate)

    // Folding changes the height of unmounted rows too, and nothing observes those.
    const previous = foldedRowsRef.current
    foldedRowsRef.current = foldedRows
    const mounted = renderedWindowRef.current
    let closing = false
    for (const [index, key] of entryKeys.entries()) {
      const height = heightIndex.heightOf(index)
      if (foldedRows.has(key)) {
        if (height === 0) continue
        if (heightIndex.isMeasured(index)) openExtentsRef.current.set(key, { height, gap: heightIndex.gapOf(index) })
        heightIndex.updateHeight(index, 0)
        if (mounted !== null && index >= mounted.start && index < mounted.end) closing = true
      } else if (previous.has(key)) {
        const open = openExtentsRef.current.get(key)
        openExtentsRef.current.delete(key)
        if (open === undefined) heightIndex.forget(index, estimate(key, index))
        else heightIndex.updateHeight(index, open.height, open.gap)
      }
    }
    if (closing && mounted !== null && foldRangeRef.current === null) {
      foldRangeRef.current = {
        startKey: entryKeys[mounted.start]!, endKey: entryKeys[mounted.end - 1]!, tail: mounted.end === entryKeys.length,
      }
    }
  }, [heightIndex, entryKeys, foldedRows, layoutMode, estimate])

  // The first slice of a session is chosen around its saved position, before anything is laid out.
  if (!landedRef.current && !revealingRef.current && initialPosition !== null) {
    const index = flowKeyToIndex.get(initialPosition.anchorKey)
    positionRef.current = index === undefined ? null : { key: entryKeys[index]!, into: -initialPosition.anchorTop }
  }

  /** Reading place as a transcript depth. */
  const depth = useCallback((): number => {
    const position = positionRef.current
    const index = position === null ? -1 : heightIndex.indexOfKey(position.key)
    if (position === null || index < 0) return 0
    const height = heightIndex.heightOf(index)
    // A row that shrank or folded away hands the place to the row after it; an estimate only says too little.
    const last = height > 0 && !heightIndex.isMeasured(index) ? height - 1 : height
    return Math.max(0, Math.min(heightIndex.offsetOf(index) + last, heightIndex.rowTopOf(index) + position.into))
  }, [heightIndex])

  const computeWindow = useCallback((): VisibleWindow => {
    const expanded = scrollExpandedRef.current
    const window = heightIndex.computeVisibleRange({
      scrollTop: depth(),
      viewportHeight: viewportHeightRef.current,
      followingTail: following(),
      overscanScreens: overscanScreens ?? (expanded ? DEFAULT_OVERSCAN_SCREENS : INITIAL_SWITCH_OVERSCAN_SCREENS),
      maxMountedBlocks: maxMountedBlocks ?? (expanded ? STEADY_MAX_MOUNTED_BLOCKS : INITIAL_SWITCH_MAX_MOUNTED_BLOCKS),
    })
    const fold = foldRangeRef.current
    if (fold === null) return window
    // Closing rows stay mounted until they come to rest, together with the rows they uncover.
    const start = heightIndex.indexOfKey(fold.startKey)
    const nextStart = start < 0 ? window.start : Math.min(start, window.start)
    if (nextStart < start && entryKeysRef.current[nextStart] !== undefined) {
      foldRangeRef.current = { ...fold, startKey: entryKeysRef.current[nextStart]! }
    }
    const end = fold.tail ? heightIndex.length : heightIndex.indexOfKey(fold.endKey) + 1
    return heightIndex.windowOf(nextStart, Math.max(end, window.end))
  }, [heightIndex, depth, overscanScreens, maxMountedBlocks, following])

  const [, forceRender] = useReducer((count: number) => count + 1, 0)
  const computed = computeWindow()
  const window = renderedWindowRef.current !== null && sameWindow(renderedWindowRef.current, computed)
    ? renderedWindowRef.current
    : computed
  renderedWindowRef.current = window

  const recompute = useCallback((): void => {
    const rendered = renderedWindowRef.current
    if (rendered === null || !sameWindow(rendered, computeWindow())) forceRender()
  }, [computeWindow])

  const cover = useCallback((): void => {
    const rendered = renderedWindowRef.current
    if (rendered === null || !rendered.virtualized) return
    const floor = Math.max(0, heightIndex.totalHeight - viewportHeightRef.current)
    const top = following() ? floor : Math.min(depth(), floor)
    const covered = heightIndex.offsetOf(rendered.start) <= top
      && (rendered.end >= heightIndex.length || heightIndex.offsetOf(rendered.end) >= top + viewportHeightRef.current)
    if (!covered) flushSync(() => { forceRender() })
  }, [heightIndex, depth, following])

  /** Record the layout of mounted rows. A folded row's box is on its way to the zero height the index already holds. */
  const measure = useCallback((): void => {
    if (renderedWindowRef.current?.virtualized !== true) return
    for (const { flowKey, height, gap } of viewport.measureRows()) {
      const index = flowKeyToIndexRef.current.get(flowKey)
      if (index === undefined || foldedRowsRef.current.has(entryKeysRef.current[index]!)) continue
      // The top spacer supplies the margin of the row below it, so that row cannot show its own.
      const margin = height === 0 ? 0 : gap ?? heightIndex.gapOf(index)
      heightIndex.updateHeight(index, height + margin, margin)
    }
  }, [heightIndex, viewport])

  /** Read the reading place from the mounted row at the viewport's top edge, or from the index inside a spacer. */
  const locate = useCallback((): void => {
    if (!viewport.laidOut || viewport.awaitingFirstSize) return
    const row = viewport.topRow()
    const mounted = row === null ? undefined : flowKeyToIndexRef.current.get(row.flowKey)
    if (row !== null && mounted !== undefined) {
      positionRef.current = { key: entryKeysRef.current[mounted]!, into: row.into }
      return
    }
    const top = viewport.transcriptDepth()
    if (top === null || heightIndex.length === 0) return
    const index = heightIndex.findIndexAtOffset(top)
    positionRef.current = { key: heightIndex.keyAt(index)!, into: top - heightIndex.rowTopOf(index) }
  }, [heightIndex, viewport])

  // Rows read layout in their own layout effects, so the hold starts while the commit still mutates the DOM.
  useInsertionEffect(() => { viewport.holdLeadRow() }, [viewport, window.start, window.virtualized])
  useLayoutEffect(() => { viewport.releaseLeadRow() }, [viewport, window.start, window.virtualized])

  // Rows start folding in their own layout effects, so only now is it known whether a batch moves them.
  useLayoutEffect(() => {
    if (foldRangeRef.current === null || foldIdleRef.current !== null) return
    // One subscription outlives later fold changes: they can re-run this effect before the rows come to rest.
    let settled = false
    const cancel = viewport.onFoldIdle(() => {
      settled = true
      foldIdleRef.current = null
      foldRangeRef.current = null
      if (landedRef.current && !revealingRef.current && !viewport.following) locate()
      recompute()
    })
    if (!settled) foldIdleRef.current = cancel
  }, [foldedRows, viewport, locate, recompute])
  useLayoutEffect(() => () => {
    foldIdleRef.current?.()
    foldIdleRef.current = null
    foldRangeRef.current = null
  }, [viewport, heightIndex])

  // Save measured heights to bounded pure-number cache on unmount.
  useLayoutEffect(() => () => {
    sessionHeightMemory.save(
      sessionRef.current, layoutModeRef.current, widthBucketRef.current,
      openExtents(heightIndex, foldedRowsRef.current, openExtentsRef.current),
    )
  }, [heightIndex])

  const committedRef = useRef<{ readonly keys: readonly string[]; readonly folded: ReadonlySet<string>; readonly mode: string; readonly window: VisibleWindow } | null>(null)
  const onCommit = useCallback((): boolean => {
    const previous = committedRef.current
    const rendered = renderedWindowRef.current!
    const next = { keys: entryKeysRef.current, folded: foldedRowsRef.current, mode: layoutModeRef.current, window: rendered }
    committedRef.current = next
    if (previous?.keys === next.keys && previous.window === rendered && previous.mode === next.mode
      && previous.folded === next.folded) return false
    measure()
    if (landedRef.current && !revealingRef.current && !viewport.following) locate()
    recompute()
    return previous?.keys === next.keys && previous.mode === next.mode && previous.folded === next.folded
  }, [measure, locate, recompute, viewport])

  const onScroll = useCallback((fromReader: boolean): void => {
    if (heightIndex.length === 0) return
    landedRef.current = true
    revealingRef.current = false
    if (fromReader) scrollExpandedRef.current = true
    locate()
    recompute()
  }, [heightIndex, locate, recompute])

  const onLayout = useCallback((viewportHeight: number, columnWidth: number): void => {
    if (viewportHeight > 0) viewportHeightRef.current = viewportHeight
    const bucket = columnWidth > 0 ? Math.round(columnWidth / 4) * 4 : 0
    if (bucket > 0 && bucket !== widthBucketRef.current) {
      if (widthBucketRef.current > 0) {
        modeExtentsRef.current = new Map()
        openExtentsRef.current = new Map()
        heightIndex.invalidateMeasurements(estimate)
      }
      widthBucketRef.current = bucket
    }
    measure()
    if (landedRef.current && !revealingRef.current && !viewport.following) locate()
    recompute()
  }, [heightIndex, estimate, measure, locate, recompute, viewport])

  const revealIndex = useCallback((entryIndex: number, alignTo: 'top' | 'center' = 'top', sync = true): number | null => {
    const key = entryKeysRef.current[entryIndex]
    if (key === undefined) return null
    const viewportHeight = viewportHeightRef.current > 0 ? viewportHeightRef.current : 800
    const height = heightIndex.heightOf(entryIndex)
    revealingRef.current = true
    positionRef.current = { key, into: alignTo === 'center' ? -Math.max(0, (viewportHeight - height) / 2) : -24 }
    if (sync) flushSync(() => { forceRender() })
    else forceRender()
    return depth()
  }, [heightIndex, depth])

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

  const isFolding = useCallback((): boolean => foldRangeRef.current !== null, [])

  return {
    window,
    index: heightIndex,
    revealIndex,
    revealKey,
    revealTurn,
    turnAtOffset,
    onScroll,
    onLayout,
    onCommit,
    cover,
    isFolding,
  }
}
