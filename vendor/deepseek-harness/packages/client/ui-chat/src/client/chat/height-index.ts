/**
 * Fenwick-tree (Binary Indexed Tree) prefix-sum height index for TranscriptViewport.
 *
 * Provides O(log M) offset lookup, O(log M) binary-lifting scrollTop->index search,
 * O(log M) measured-height updates, O(M) linear rebuild on prepend/reorder, and
 * bounded visible-window calculation with +/- screen overscan. The mount budget
 * only trims overscan; rows needed to cover the real viewport are never dropped.
 * Pure data: holds zero DOM, Observer, or React references.
 */

/** Overscan mount budget; visible rows are always included even when they exceed it. */
export const DEFAULT_MAX_MOUNTED_BLOCKS = 64
/** Initial switch/open overscan budget; visible rows are always included. */
export const INITIAL_SWITCH_MAX_MOUNTED_BLOCKS = 8
/** Tight initial overscan margin (0.1 screen) to avoid mounting offscreen DOM on warm switch. */
export const INITIAL_SWITCH_OVERSCAN_SCREENS = 0.1
/** Steady-state scroll mount budget once the reader begins scrolling. */
export const STEADY_MAX_MOUNTED_BLOCKS = 32
/** Default steady-state overscan margin above and below the viewport, in viewport heights. */
export const DEFAULT_OVERSCAN_SCREENS = 0.5
/** Fallback viewport height used before ResizeObserver delivers the first measurement. */
export const DEFAULT_ESTIMATED_VIEWPORT_HEIGHT = 800
/** Default estimated block height in CSS pixels before a block is measured. */
export const DEFAULT_ESTIMATED_BLOCK_HEIGHT = 96
/** Threshold below which headless (viewportHeight === 0) short transcripts mount directly without slicing. */
const HEADLESS_SHORT_TRANSCRIPT_CAP = 28
/** Maximum number of per-key heights remembered across list mutations. */
const MAX_REMEMBERED_HEIGHTS = 4096
/** Ignore sub-quarter-pixel measurement jitter when updating heights. */
const HEIGHT_EPSILON = 0.25

/** A row's measured extent. `height` includes `gap`, the margin above the row, so extents add up to row offsets. */
export interface RowExtent {
  readonly height: number
  readonly gap: number
}

/** Bounded render slice and spacer geometry produced for one viewport state. */
export interface VisibleWindow {
  /** Inclusive start index in the entries array. */
  readonly start: number
  /** Exclusive end index in the entries array. */
  readonly end: number
  /** Height of unmounted blocks above `start`, in CSS px. */
  readonly topSpacer: number
  /** Height of unmounted blocks at/after `end`, in CSS px. */
  readonly bottomSpacer: number
  /** Sum of all block heights across `[0, length)`, in CSS px. */
  readonly totalHeight: number
  /** Whether virtualization is actively slicing a subset of entries. */
  readonly virtualized: boolean
}

/** Inputs to compute the bounded visible range from the height index. */
export interface VisibleRangeQuery {
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly followingTail?: boolean
  readonly overscanScreens?: number
  readonly maxMountedBlocks?: number
  /** Number of trailing blocks kept warm when following tail. */
  readonly tailPinnedCount?: number
}

/**
 * Fenwick-tree prefix-sum height index supporting O(log M) queries and updates.
 */
export class TranscriptHeightIndex {
  private keys: string[] = []
  private readonly keyToIndex = new Map<string, number>()
  /** Measured heights remembered by stable entry key across mutations/sessions. */
  private readonly measuredByKey = new Map<string, RowExtent>()
  private heights = new Float64Array(64)
  private measured = new Uint8Array(64)
  /** 1-indexed Binary Indexed Tree storing prefix sums of `heights`. */
  private tree = new Float64Array(65)
  private count = 0
  private sum = 0

  constructor(initialMeasured?: ReadonlyMap<string, RowExtent>) {
    if (initialMeasured !== undefined) {
      for (const [key, extent] of initialMeasured) {
        if (Number.isFinite(extent.height) && extent.height >= 0) this.measuredByKey.set(key, extent)
      }
    }
  }

  /** Number of indexed blocks (M). */
  get length(): number {
    return this.count
  }

  /** Total height of all indexed blocks in CSS px. */
  get totalHeight(): number {
    return this.sum
  }

  /** Stable key at `index`, or undefined if out of range. */
  keyAt(index: number): string | undefined {
    return this.keys[index]
  }

  /** O(1) lookup of an entry's current index by stable key (-1 if absent). */
  indexOfKey(key: string): number {
    return this.keyToIndex.get(key) ?? -1
  }

  /** O(1) height of block at `index` (0 if out of range). */
  heightOf(index: number): number {
    if (index < 0 || index >= this.count) return 0
    return this.heights[index]!
  }

  /** Margin above the row at `index`, or 0 before it was measured below another row. */
  gapOf(index: number): number {
    const key = this.keys[index]
    return key === undefined ? 0 : this.measuredByKey.get(key)?.gap ?? 0
  }

  /** Top edge of the row's own box, below its margin. */
  rowTopOf(index: number): number {
    return this.offsetOf(index) + (this.heightOf(index) === 0 ? 0 : this.gapOf(index))
  }

  /** Whether block at `index` has a real measured height. */
  isMeasured(index: number): boolean {
    if (index < 0 || index >= this.count) return false
    return this.measured[index] === 1
  }

  /**
   * O(log M) cumulative height of blocks `[0, index)`, i.e. top offset of `index`.
   * Clamps `index` to `[0, length]`.
   */
  offsetOf(index: number): number {
    if (index <= 0) return 0
    if (index >= this.count) return this.sum
    let acc = 0
    for (let i = index; i > 0; i -= i & -i) {
      acc += this.tree[i]!
    }
    return acc
  }

  /** O(log M) top offset of `key`, or null if absent. */
  offsetOfKey(key: string): number | null {
    const index = this.keyToIndex.get(key)
    return index === undefined ? null : this.offsetOf(index)
  }

  /**
   * O(log M) Fenwick binary-lifting search: find the first index whose bottom
   * offset (`offsetOf(index + 1)`) is strictly greater than `offset`.
   * Returns 0 for `offset <= 0` and `Math.max(0, length - 1)` when `offset >= totalHeight`.
   */
  findIndexAtOffset(offset: number): number {
    const n = this.count
    if (n === 0 || offset <= 0) return 0
    if (offset >= this.sum) return n - 1
    let idx = 0
    let remaining = offset
    // Highest power of 2 <= n
    let bit = 1
    while ((bit << 1) <= n) bit <<= 1
    while (bit > 0) {
      const next = idx + bit
      if (next <= n && this.tree[next]! <= remaining) {
        remaining -= this.tree[next]!
        idx = next
      }
      bit >>= 1
    }
    return Math.min(idx, n - 1)
  }

  /**
   * O(log M) calibrate one block's measured height.
   * @param index - row to calibrate.
   * @param nextHeight - extent of the row including the margin above it.
   * @param gap - margin above the row; omitted callers keep the known one.
   * @returns height delta (`next - previous`), or 0 when unchanged within epsilon.
   */
  updateHeight(index: number, nextHeight: number, gap = this.gapOf(index)): number {
    if (index < 0 || index >= this.count) return 0
    const normalized = Number.isFinite(nextHeight) && nextHeight >= 0 ? nextHeight : 0
    const previous = this.heights[index]!
    const delta = normalized - previous
    const key = this.keys[index]
    if (key !== undefined) {
      this.rememberMeasured(key, { height: normalized, gap })
    }
    this.measured[index] = 1
    if (Math.abs(delta) < HEIGHT_EPSILON) return 0
    this.heights[index] = normalized
    this.sum = Math.max(0, this.sum + delta)
    this.addFenwick(index + 1, delta)
    return delta
  }

  /** O(log M) calibrate by stable key. Returns height delta and index, or null if absent. */
  updateHeightByKey(key: string, nextHeight: number): { readonly index: number; readonly delta: number } | null {
    const index = this.keyToIndex.get(key)
    if (index === undefined) return null
    return { index, delta: this.updateHeight(index, nextHeight) }
  }

  /**
   * Drop what was measured for one block and return it to an estimate.
   * @param index - row whose measured extent no longer describes it.
   * @param estimate - extent to assume until it is measured again.
   */
  forget(index: number, estimate: number): void {
    this.updateHeight(index, sanitizeEstimate(estimate), 0)
    const key = this.keys[index]
    if (key === undefined) return
    this.measuredByKey.delete(key)
    this.measured[index] = 0
  }

  /**
   * Synchronize index with the latest ordered entry keys.
   * - Pure tail append runs in O(k log M).
   * - Prepend and arbitrary reorder run in O(M) linear Fenwick build, reusing
   *   all remembered real measurements by stable key.
   */
  syncKeys(
    nextKeys: readonly string[],
    estimateHeight: (key: string, index: number) => number = () => DEFAULT_ESTIMATED_BLOCK_HEIGHT,
  ): void {
    const prevCount = this.count
    const nextCount = nextKeys.length

    // Fast path: identical length and keys.
    if (prevCount === nextCount) {
      let same = true
      for (let i = 0; i < nextCount; i++) {
        if (this.keys[i] !== nextKeys[i]) {
          same = false
          break
        }
      }
      if (same) return
    }

    // Fast path: pure tail append (prefix [0, prevCount) unchanged).
    if (nextCount > prevCount && prevCount > 0) {
      let isAppend = true
      for (let i = 0; i < prevCount; i++) {
        if (this.keys[i] !== nextKeys[i]) {
          isAppend = false
          break
        }
      }
      if (isAppend) {
        this.ensureCapacity(nextCount)
        this.count = nextCount
        for (let i = prevCount; i < nextCount; i++) {
          const key = nextKeys[i]!
          this.keys.push(key)
          this.keyToIndex.set(key, i)
          const known = this.measuredByKey.get(key)?.height
          const h = known !== undefined ? known : sanitizeEstimate(estimateHeight(key, i))
          this.heights[i] = h
          this.measured[i] = known !== undefined ? 1 : 0
          this.sum += h
          this.appendFenwick(i + 1, h)
        }
        return
      }
    }

    // O(M) linear Fenwick rebuild.
    this.ensureCapacity(nextCount)
    this.keys = nextKeys.slice()
    this.keyToIndex.clear()
    this.count = nextCount
    this.sum = 0
    for (let i = 0; i < nextCount; i++) {
      const key = nextKeys[i]!
      this.keyToIndex.set(key, i)
      const known = this.measuredByKey.get(key)?.height
      const h = known !== undefined ? known : sanitizeEstimate(estimateHeight(key, i))
      this.heights[i] = h
      this.measured[i] = known !== undefined ? 1 : 0
      this.sum += h
    }
    this.rebuildTreeLinear()
  }

  /**
   * Discard all measured heights (e.g. after column width, font size, or presentation mode changes)
   * and rebuild with fresh estimates in O(M).
   * @param estimateHeight - extent of a row that has no known one.
   * @param known - extents measured earlier under the layout that now applies.
   */
  invalidateMeasurements(
    estimateHeight: (key: string, index: number) => number = () => DEFAULT_ESTIMATED_BLOCK_HEIGHT,
    known?: ReadonlyMap<string, RowExtent>,
  ): void {
    this.measuredByKey.clear()
    for (const [key, extent] of known ?? []) this.measuredByKey.set(key, extent)
    this.sum = 0
    for (let i = 0; i < this.count; i++) {
      const extent = this.measuredByKey.get(this.keys[i]!)
      const h = extent?.height ?? sanitizeEstimate(estimateHeight(this.keys[i]!, i))
      this.heights[i] = h
      this.measured[i] = extent === undefined ? 0 : 1
      this.sum += h
    }
    this.rebuildTreeLinear()
  }

  /** Snapshot of measured rows for cross-switch height warm-start (pure numbers only). */
  exportMeasuredHeights(): Map<string, RowExtent> {
    return new Map(this.measuredByKey)
  }

  /**
   * Describe a slice with current heights. The first mounted row has no margin of its own, so the top spacer
   * ends where that row's box begins.
   * @param start - first mounted index.
   * @param end - index after the last mounted row.
   * @returns the slice and the spacers that stand for the rows outside it.
   */
  windowOf(start: number, end: number): VisibleWindow {
    let lead = start
    while (lead < end - 1 && this.heightOf(lead) === 0) lead++
    return {
      start,
      end,
      topSpacer: start === 0 ? 0 : this.rowTopOf(lead),
      bottomSpacer: end >= this.count ? 0 : Math.max(0, this.sum - this.offsetOf(end)),
      totalHeight: this.sum,
      virtualized: start > 0 || end < this.count,
    }
  }

  /**
   * Compute the bounded visible slice `[start, end)` and top/bottom spacers in O(log M).
   * `maxMountedBlocks` (default 64) trims overscan around the visible rows; when the real
   * viewport itself spans more rows than the budget, those visible rows are all included.
   */
  computeVisibleRange(query: VisibleRangeQuery): VisibleWindow {
    const n = this.count
    if (n === 0) {
      return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0, totalHeight: 0, virtualized: false }
    }
    const maxBlocks = Math.max(1, query.maxMountedBlocks ?? DEFAULT_MAX_MOUNTED_BLOCKS)
    const overscanScreens = Math.max(0, query.overscanScreens ?? DEFAULT_OVERSCAN_SCREENS)
    const hasRealViewport = Number.isFinite(query.viewportHeight) && query.viewportHeight > 0

    // Short transcripts within the mounted budget and without an oversized scrollable span mount directly.
    if (!hasRealViewport && n <= Math.max(maxBlocks, HEADLESS_SHORT_TRANSCRIPT_CAP)) {
      return this.windowOf(0, n)
    }
    if (hasRealViewport && n <= maxBlocks && this.sum <= query.viewportHeight * (1 + overscanScreens * 2)) {
      return this.windowOf(0, n)
    }

    const viewportHeight = hasRealViewport ? query.viewportHeight : DEFAULT_ESTIMATED_VIEWPORT_HEIGHT
    const overscanPx = viewportHeight * overscanScreens
    const maxScrollTop = Math.max(0, this.sum - viewportHeight)
    const effectiveScrollTop = query.followingTail === true
      ? maxScrollTop
      : Math.max(0, Math.min(maxScrollTop, Number.isFinite(query.scrollTop) ? query.scrollTop : 0))

    const trimToBudget = (
      rangeStart: number,
      rangeEnd: number,
      mandatoryStart: number,
      mandatoryEnd: number,
    ): readonly [number, number] => {
      if (rangeEnd - rangeStart <= maxBlocks) return [rangeStart, rangeEnd]
      const mandatoryCount = mandatoryEnd - mandatoryStart
      if (mandatoryCount >= maxBlocks) return [mandatoryStart, mandatoryEnd]
      const spare = maxBlocks - mandatoryCount
      const above = Math.min(mandatoryStart - rangeStart, Math.floor(spare / 2))
      const below = Math.min(rangeEnd - mandatoryEnd, spare - above)
      let nextStart = mandatoryStart - above
      let nextEnd = mandatoryEnd + below
      const remaining = spare - above - below
      if (remaining > 0) {
        const extraAbove = Math.min(remaining, nextStart)
        nextStart -= extraAbove
        nextEnd += Math.min(remaining - extraAbove, n - nextEnd)
      }
      return [nextStart, nextEnd]
    }

    let start: number
    let end: number

    if (hasRealViewport) {
      // Compute the true visible range first, then let maxBlocks trim only overscan.
      const visibleStart = this.findIndexAtOffset(effectiveScrollTop)
      const visibleEnd = Math.min(n, this.findIndexAtOffset(effectiveScrollTop + viewportHeight) + 1)
      const topBound = Math.max(0, effectiveScrollTop - overscanPx)
      const bottomBound = effectiveScrollTop + viewportHeight + overscanPx
      start = this.findIndexAtOffset(topBound)
      end = Math.min(n, this.findIndexAtOffset(bottomBound) + 1)
      start = Math.min(start, visibleStart)
      end = Math.max(end, visibleEnd)
      const trimmed = trimToBudget(start, end, visibleStart, visibleEnd)
      start = trimmed[0]
      end = trimmed[1]
      if (query.followingTail === true) {
        const tailPin = Math.min(n, Math.min(maxBlocks, Math.max(0, query.tailPinnedCount ?? 4)))
        if (n - start < tailPin) start = Math.max(0, n - tailPin)
      }
    } else if (query.followingTail === true) {
      // Headless tail mode keeps the legacy bounded tail slice before a viewport is measured.
      const topBound = Math.max(0, this.sum - viewportHeight - overscanPx)
      start = this.findIndexAtOffset(topBound)
      end = n
      if (end - start > maxBlocks) {
        start = Math.max(0, n - maxBlocks)
      }
      const tailPin = Math.min(n, Math.min(maxBlocks, Math.max(0, query.tailPinnedCount ?? 4)))
      if (n - start < tailPin) start = Math.max(0, n - tailPin)
    } else {
      // The estimated viewport only needs the row the position names and those after it, up to the budget.
      start = this.findIndexAtOffset(Math.max(0, effectiveScrollTop - overscanPx))
      end = Math.min(n, this.findIndexAtOffset(effectiveScrollTop + viewportHeight + overscanPx) + 1)
      if (end - start > maxBlocks) {
        start = Math.min(this.findIndexAtOffset(effectiveScrollTop), n - maxBlocks)
        end = start + maxBlocks
      }
    }

    if (start > end) start = end
    return this.windowOf(start, end)
  }

  private addFenwick(oneBasedIndex: number, delta: number): void {
    const n = this.count
    for (let i = oneBasedIndex; i <= n; i += i & -i) {
      this.tree[i] = this.tree[i]! + delta
    }
  }

  /** Set the node of a row added at the end; it also covers earlier rows, whose sums are in its child nodes. */
  private appendFenwick(oneBasedIndex: number, height: number): void {
    let covered = height
    for (let step = 1; step < (oneBasedIndex & -oneBasedIndex); step <<= 1) {
      covered += this.tree[oneBasedIndex - step]!
    }
    this.tree[oneBasedIndex] = covered
  }

  private rebuildTreeLinear(): void {
    const n = this.count
    this.tree.fill(0, 0, n + 1)
    for (let i = 1; i <= n; i++) {
      this.tree[i] = this.tree[i]! + this.heights[i - 1]!
      const parent = i + (i & -i)
      if (parent <= n) {
        this.tree[parent] = this.tree[parent]! + this.tree[i]!
      }
    }
  }

  private ensureCapacity(required: number): void {
    if (required <= this.heights.length) return
    let nextCap = this.heights.length
    while (nextCap < required) nextCap *= 2
    const nextHeights = new Float64Array(nextCap)
    nextHeights.set(this.heights.subarray(0, this.count))
    this.heights = nextHeights
    const nextMeasured = new Uint8Array(nextCap)
    nextMeasured.set(this.measured.subarray(0, this.count))
    this.measured = nextMeasured
    const nextTree = new Float64Array(nextCap + 1)
    nextTree.set(this.tree.subarray(0, this.count + 1))
    this.tree = nextTree
  }

  private rememberMeasured(key: string, extent: RowExtent): void {
    if (this.measuredByKey.has(key)) {
      this.measuredByKey.delete(key)
    } else if (this.measuredByKey.size >= MAX_REMEMBERED_HEIGHTS) {
      const oldest = this.measuredByKey.keys().next().value
      if (oldest !== undefined) this.measuredByKey.delete(oldest)
    }
    this.measuredByKey.set(key, extent)
  }
}

function sanitizeEstimate(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ESTIMATED_BLOCK_HEIGHT
}

/** Lightweight pure-number cross-session height cache (zero DOM, zero ReactNode, zero text). */
export interface CachedSessionHeights {
  readonly layoutMode: string
  readonly widthBucket: number
  readonly heights: ReadonlyMap<string, RowExtent>
}

const MAX_CACHED_SESSIONS = 16
const MAX_CACHED_KEYS_PER_SESSION = 2048

/** Bounded LRU memory for per-session measured block heights across warm switches. */
export class SessionHeightMemory {
  private readonly entries = new Map<string, CachedSessionHeights>()

  read(sessionId: string, layoutMode: string, widthBucket: number): ReadonlyMap<string, RowExtent> | undefined {
    const cached = this.entries.get(sessionId)
    if (cached === undefined) return undefined
    if (cached.layoutMode !== layoutMode) return undefined
    if (widthBucket > 0 && cached.widthBucket > 0 && cached.widthBucket !== widthBucket) return undefined
    // Refresh LRU order
    this.entries.delete(sessionId)
    this.entries.set(sessionId, cached)
    return cached.heights
  }

  save(sessionId: string, layoutMode: string, widthBucket: number, heights: ReadonlyMap<string, RowExtent>): void {
    if (heights.size === 0) return
    const bounded = new Map<string, RowExtent>()
    let count = 0
    for (const [k, v] of heights) {
      if (count >= MAX_CACHED_KEYS_PER_SESSION) break
      bounded.set(k, v)
      count += 1
    }
    this.entries.delete(sessionId)
    if (this.entries.size >= MAX_CACHED_SESSIONS) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(sessionId, { layoutMode, widthBucket, heights: bounded })
  }

  clear(sessionId: string): void {
    this.entries.delete(sessionId)
  }
}
