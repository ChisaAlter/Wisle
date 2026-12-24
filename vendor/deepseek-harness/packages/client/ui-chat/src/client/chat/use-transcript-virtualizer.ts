/**
 * Fenwick-tree backed TranscriptViewport virtualizer hook.
 *
 * Computes bounded visible slices with screen overscan (visible rows are never
 * trimmed by the mount budget), calibrates actual block heights via a single
 * shared ResizeObserver (zero getComputedStyle / zero mount-time synchronous
 * clientHeight reads), and compensates anchor drift on prepend or above-viewport
 * expansion (<= 2px).
 */
import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react'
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
  /** Apply any pending relative prepend scroll compensation once. */
  readonly settlePrepend: () => void
}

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
  sessionId, entries, nodeStore, groupedView, layoutMode, followingTail, initialAnchorKey, viewport,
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
    heightIndexRef.current = new TranscriptHeightIndex(cached)
    pinnedIndexRef.current = null
    scrollTopRef.current = 0
    scrollExpandedRef.current = false
    readerPositionedRef.current = false
    pendingPrependRef.current = 0
    observedRowsRef.current = new Set()
    alignedRowsRef.current = new Set()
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
    const res = heightIndex.syncKeys(entryKeys, (_key, idx) => {
      const entry = entries[idx]
      if (entry === undefined) return DEFAULT_ESTIMATED_BLOCK_HEIGHT
      return estimateEntryHeight(entry, nodeStore, groupedView)
    })
    if (res.changed && res.kind === 'prepend' && res.prependedCount > 0 && pinnedIndexRef.current !== null) {
      pinnedIndexRef.current += res.prependedCount
    }
    if (res.changed && res.kind === 'prepend' && res.prependedHeight > 0 && !following()) {
      // The last scroll event may still be undelivered. Rows are not committed yet, so this read is the true base.
      const base = pendingPrependRef.current === 0 ? viewport.currentScrollTop() : null
      scrollTopRef.current = (base ?? scrollTopRef.current) + res.prependedHeight
      pendingPrependRef.current += res.prependedHeight
    }
    return res
  }, [heightIndex, entryKeys, entries, nodeStore, groupedView, following, viewport])

  const entryKeysRef = useRef(entryKeys)
  entryKeysRef.current = entryKeys
  /** Last chosen slice and the scrollTop it was chosen for. */
  const settledWindowRef = useRef<{
    readonly keys: readonly string[]
    readonly scrollTop: number
    readonly window: VisibleWindow
  } | null>(null)
  const coversViewport = useCallback((candidate: VisibleWindow): boolean => {
    const top = scrollTopRef.current
    const bottom = Math.min(top + viewportHeightRef.current, heightIndex.totalHeight)
    return heightIndex.offsetOf(candidate.start) <= top && heightIndex.offsetOf(candidate.end) >= bottom
  }, [heightIndex])

  const computeWindow = useCallback((): VisibleWindow => {
    const pinned = pinnedIndexRef.current
    const expanded = scrollExpandedRef.current
    const effectiveMaxBlocks = maxMountedBlocks
      ?? (expanded ? STEADY_MAX_MOUNTED_BLOCKS : INITIAL_SWITCH_MAX_MOUNTED_BLOCKS)
    const effectiveOverscan = overscanScreens
      ?? (expanded ? DEFAULT_OVERSCAN_SCREENS : INITIAL_SWITCH_OVERSCAN_SCREENS)
    // Row margins are outside measured heights, so mounting a boundary row can shift native anchoring by a few
    // pixels and ask for the opposite window. Keep a slice that still covers the viewport within that range.
    const settled = settledWindowRef.current
    if (settled !== null && settled.keys === entryKeysRef.current && !following()
      && Math.abs(scrollTopRef.current - settled.scrollTop) <= WINDOW_SETTLE_PX
      && settled.window.virtualized && (pinned === null || (pinned >= settled.window.start && pinned < settled.window.end))
      && settled.window.end <= heightIndex.length && coversViewport(settled.window)) {
      return heightIndex.windowOf(settled.window.start, settled.window.end)
    }
    return heightIndex.computeVisibleRange({
      scrollTop: scrollTopRef.current,
      viewportHeight: viewportHeightRef.current,
      followingTail: pinned === null && following(),
      overscanScreens: effectiveOverscan,
      maxMountedBlocks: effectiveMaxBlocks,
      pinnedIndex: pinned,
    })
  }, [heightIndex, overscanScreens, maxMountedBlocks, following, coversViewport])

  const [, forceRender] = useReducer((count: number) => count + 1, 0)
  const visibleWindowRef = useRef<VisibleWindow | null>(null)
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

  const settlePrepend = useCallback(() => {
    const pending = pendingPrependRef.current
    if (pending === 0) return
    pendingPrependRef.current = 0
    const base = scrollTopRef.current - pending
    const actual = viewport.currentScrollTop()
    // Reading scrollTop flushes layout, and native anchoring has already moved the scroller by then when
    // the old rows stayed mounted above a nonzero offset. Adding the estimate again would shift it twice.
    const anchored = actual !== null && actual - base > pending / 2
    if (visibleWindowRef.current?.virtualized === true && !anchored) {
      viewport.compensateVirtualOffset(pending)
      scrollTopRef.current = viewport.currentScrollTop() ?? scrollTopRef.current
    } else {
      scrollTopRef.current = actual ?? Math.max(0, base)
    }
  }, [viewport])

  // Fallback relative compensation when no content-commit bridge settled the prepend first.
  useLayoutEffect(() => {
    if (syncResult.kind === 'prepend' && syncResult.prependedHeight > 0 && !following()) {
      settlePrepend()
    }
  }, [syncResult, following, settlePrepend])

  // Invalidate measured heights when presentation layoutMode changes.
  useLayoutEffect(() => {
    if (layoutModeRef.current === layoutMode) return
    layoutModeRef.current = layoutMode
    heightIndex.invalidateMeasurements((_key, idx) => {
      const entry = entriesRef.current[idx]
      return entry === undefined
        ? DEFAULT_ESTIMATED_BLOCK_HEIGHT
        : estimateEntryHeight(entry, nodeStoreRef.current, groupedViewRef.current)
    })
    commitWindow(false)
  }, [layoutMode, heightIndex, commitWindow])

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
    let deltaAbove = 0
    let changedAny = false
    const anchorOffset = scrollTopRef.current
    const actual = viewport.currentScrollTop()
    const externallyMoved = actual !== null && Math.abs(actual - anchorOffset) >= 0.5
    if (externallyMoved) scrollTopRef.current = actual
    for (const { flowKey, height: measured } of measurements) {
      const idx = flowKeyToIndexRef.current.get(flowKey)
      if (idx === undefined) continue
      const aligned = alignedRowsRef.current.has(flowKey)
      observedRowsRef.current.add(flowKey)
      const blockTop = heightIndex.offsetOf(idx)
      const oldHeight = heightIndex.heightOf(idx)
      const delta = heightIndex.updateHeight(idx, measured)
      if (delta !== 0) {
        changedAny = true
        // Compensate blocks that were above the viewport before this batch's growth.
        if (!following() && !aligned && blockTop + oldHeight <= anchorOffset + deltaAbove + 2) {
          deltaAbove += delta
        }
      }
    }
    alignedRowsRef.current = new Set()
    if (!externallyMoved && Math.abs(deltaAbove) >= 0.5 && !following() && visibleWindowRef.current?.virtualized === true) {
      viewport.compensateVirtualOffset(deltaAbove)
      scrollTopRef.current = Math.max(0, scrollTopRef.current + deltaAbove)
    }
    if (changedAny && visibleWindowRef.current?.virtualized === true) {
      commitWindow(false)
    }
  }, [heightIndex, viewport, commitWindow, following])

  // Register currently mounted blocks on the viewport's single ResizeObserver only while virtualized (O(V), V <= 64).
  useLayoutEffect(() => {
    viewport.syncVirtualBlockObservation(window.virtualized)
  }, [viewport, window.virtualized, window.start, window.end, entries])

  const onScrollTop = useCallback((nextScrollTop: number, fromReader = true) => {
    scrollTopRef.current = Math.max(0, nextScrollTop)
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
  }, [heightIndex, commitWindow, coversViewport])

  const onAnchorAligned = useCallback(() => {
    const mounted = visibleWindowRef.current
    const aligned = new Set<string>()
    if (mounted !== null) {
      for (const entry of entriesRef.current.slice(mounted.start, mounted.end)) {
        const flowKey = entryFlowKey(entry)
        if (!observedRowsRef.current.has(flowKey)) aligned.add(flowKey)
      }
    }
    alignedRowsRef.current = aligned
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
      heightIndex.invalidateMeasurements((_key, idx) => {
        const entry = entriesRef.current[idx]
        return entry === undefined
          ? DEFAULT_ESTIMATED_BLOCK_HEIGHT
          : estimateEntryHeight(entry, nodeStoreRef.current, groupedViewRef.current)
      })
      shouldRecompute = true
    } else if (nextBucket > 0 && widthBucketRef.current === 0) {
      widthBucketRef.current = nextBucket
    }
    if (shouldRecompute) commitWindow(false)
  }, [heightIndex, commitWindow])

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
    settlePrepend,
  }
}
