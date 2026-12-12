/**
 * Prefix-sum index (Fenwick tree / Binary Indexed Tree) tracking per-line
 * wrapped heights and cumulative Y offsets in O(log N) time.
 */
export class LineHeightIndex {
  private count: number
  private defaultHeight: number
  private heights: (number | undefined)[]
  private tree: Float64Array

  constructor(count = 0, defaultHeight = 20) {
    this.count = Math.max(0, count)
    this.defaultHeight = defaultHeight > 0 ? defaultHeight : 20
    this.heights = new Array<number | undefined>(this.count)
    this.tree = new Float64Array(this.count + 1)
  }

  /** Rebuild the index in O(N) from an optional cached height array. */
  reset(
    count: number,
    defaultHeight: number,
    cachedHeights?: readonly (number | undefined)[],
  ): void {
    const nextCount = Math.max(0, count)
    const nextDefault = defaultHeight > 0 ? defaultHeight : 20
    this.count = nextCount
    this.defaultHeight = nextDefault
    this.heights = new Array<number | undefined>(nextCount)
    const tree = new Float64Array(nextCount + 1)

    for (let index = 0; index < nextCount; index += 1) {
      const measured = cachedHeights?.[index]
      this.heights[index] = measured
      const effective = measured !== undefined && measured > 0 ? measured : nextDefault
      const delta = effective - nextDefault
      if (delta !== 0) {
        const treeIdx = index + 1
        tree[treeIdx] = (tree[treeIdx] ?? 0) + delta
      }
    }

    for (let treeIdx = 1; treeIdx <= nextCount; treeIdx += 1) {
      const parent = treeIdx + (treeIdx & -treeIdx)
      if (parent <= nextCount) {
        tree[parent] = (tree[parent] ?? 0) + (tree[treeIdx] ?? 0)
      }
    }

    this.tree = tree
  }

  getCount(): number {
    return this.count
  }

  getDefaultHeight(): number {
    return this.defaultHeight
  }

  getHeight(index: number): number {
    if (index < 0 || index >= this.count) return this.defaultHeight
    const measured = this.heights[index]
    return measured !== undefined && measured > 0 ? measured : this.defaultHeight
  }

  hasMeasured(index: number): boolean {
    return index >= 0 && index < this.count && this.heights[index] !== undefined
  }

  /** Update one line's measured height in O(log N); returns true if effective height changed. */
  setHeight(index: number, height: number): boolean {
    if (index < 0 || index >= this.count) return false
    const prevMeasured = this.heights[index]
    const prevEffective = prevMeasured !== undefined && prevMeasured > 0 ? prevMeasured : this.defaultHeight
    const nextEffective = height > 0 ? height : this.defaultHeight
    this.heights[index] = height
    const diff = nextEffective - prevEffective
    if (diff === 0) return false
    for (let treeIdx = index + 1; treeIdx <= this.count; treeIdx += treeIdx & -treeIdx) {
      this.tree[treeIdx] = (this.tree[treeIdx] ?? 0) + diff
    }
    return true
  }

  /** Cumulative Y offset of the top of 0-based `index` (`0 .. count`) in O(log N). */
  getOffset(index: number): number {
    const clamped = Math.max(0, Math.min(index, this.count))
    let delta = 0
    for (let treeIdx = clamped; treeIdx > 0; treeIdx -= treeIdx & -treeIdx) {
      delta += this.tree[treeIdx] ?? 0
    }
    return clamped * this.defaultHeight + delta
  }

  /** Total height of all lines in O(log N). */
  getTotalHeight(): number {
    return this.getOffset(this.count)
  }

  /**
   * Find the inclusive `[start, end]` 0-based line range intersecting
   * `[scrollTop - overscanPx, scrollTop + clientHeight + overscanPx]`.
   */
  findVisibleRange(
    scrollTop: number,
    clientHeight: number,
    overscanPx: number,
    fallbackLines: number,
  ): readonly [number, number] {
    if (this.count === 0) return [0, -1]
    if (clientHeight <= 0) {
      return [0, Math.min(this.count - 1, Math.max(0, fallbackLines - 1))]
    }
    const visibleTop = Math.max(0, scrollTop - overscanPx)
    const visibleBottom = scrollTop + clientHeight + overscanPx

    // First line whose bottom (offset(i + 1)) >= visibleTop.
    let low = 0
    let high = this.count - 1
    let first = -1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (this.getOffset(mid + 1) >= visibleTop) {
        first = mid
        high = mid - 1
      } else {
        low = mid + 1
      }
    }
    if (first === -1) return [this.count - 1, this.count - 1]

    // Last line whose top (offset(i)) <= visibleBottom.
    low = first
    high = this.count - 1
    let last = first
    while (low <= high) {
      const mid = (low + high) >> 1
      if (this.getOffset(mid) <= visibleBottom) {
        last = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }

    return [first, Math.max(first, last)]
  }
}
