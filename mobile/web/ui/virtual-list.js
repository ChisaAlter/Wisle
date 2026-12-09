// Lightweight viewport virtualizer for the mobile conversation log.
// Maintains a measured row-height cache and computes the visible slice plus
// top/bottom spacer heights compatible with a flex-column gap layout.

/** @type {Record<string, number>} */
const DEFAULT_ROW_HEIGHTS = {
  user: 56,
  assistant: 96,
  'turn-process': 36,
  reasoning: 36,
  tool: 36,
  todo: 80,
  changes: 80,
  error: 44,
  meta: 32,
};

/** @param {any} row */
function defaultRowHeight(row) {
  return DEFAULT_ROW_HEIGHTS[row?.role] || 48;
}

function createVirtualList({
  gap = 16,
  overscanPx = 600,
  overscanCount = 4,
  minRowsToVirtualize = 24,
} = {}) {
  /** @type {Map<string, number>} */
  const heights = new Map();

  /**
   * @param {any} row
   * @param {string} rowKey
   */
  const heightOf = (row, rowKey) => heights.get(rowKey) ?? defaultRowHeight(row);

  return {
    /**
     * @param {string} rowKey
     * @param {number} height
     */
    measure(rowKey, height) {
      const next = Math.ceil(Number(height) || 0);
      if (!Number.isFinite(next) || next <= 0) return { changed: false, delta: 0 };
      const prev = heights.get(rowKey);
      if (prev === next) return { changed: false, delta: 0 };
      heights.set(rowKey, next);
      return { changed: true, delta: prev == null ? 0 : next - prev, prev: prev ?? null, next };
    },

    heightOf,

    /**
     * @param {any[]} rows
     * @param {number} targetIndex
     * @param {(row: any) => string} key
     */
    estimateOffset(rows, targetIndex, key) {
      let y = 0;
      const limit = Math.min(targetIndex, rows.length);
      for (let i = 0; i < limit; i += 1) {
        y += heightOf(rows[i], key(rows[i])) + gap;
      }
      return y;
    },

    /**
     * @param {any[]} rows
     * @param {{ key: (row: any) => string, scrollTop?: number, clientHeight?: number, anchor?: string, topOffset?: number }} options
     */
    computeWindow(rows, { key, scrollTop = 0, clientHeight = 0, anchor = 'hold', topOffset = 0 }) {
      const n = rows.length;
      if (n === 0 || n <= minRowsToVirtualize || clientHeight <= 0) {
        return { start: 0, end: n, topHeight: 0, bottomHeight: 0, totalHeight: 0, virtualized: false };
      }

      const offsets = new Float64Array(n + 1);
      for (let i = 0; i < n; i += 1) {
        const h = heightOf(rows[i], key(rows[i]));
        offsets[i + 1] = offsets[i] + h + (i < n - 1 ? gap : 0);
      }
      const totalHeight = offsets[n];
      const effectiveScrollTop = anchor === 'bottom'
        ? Math.max(0, totalHeight - clientHeight)
        : Math.max(0, scrollTop - topOffset);

      const viewStart = Math.max(0, effectiveScrollTop - overscanPx);
      const viewEnd = effectiveScrollTop + clientHeight + overscanPx;

      // Binary search first index whose bottom >= viewStart.
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offsets[mid + 1] < viewStart) lo = mid + 1;
        else hi = mid;
      }
      const start = Math.max(0, lo - overscanCount);

      // Binary search first index whose top > viewEnd.
      lo = start;
      hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offsets[mid] <= viewEnd) lo = mid + 1;
        else hi = mid;
      }
      const end = Math.min(n, Math.max(start + 1, lo + overscanCount));

      // Account for flex `gap` between spacers and adjacent mounted rows.
      const topHeight = start > 0 ? Math.max(0, Math.round(offsets[start] - gap)) : 0;
      const bottomHeight = end < n ? Math.max(0, Math.round(totalHeight - offsets[end])) : 0;

      return { start, end, topHeight, bottomHeight, totalHeight: Math.round(totalHeight), virtualized: true };
    },

    reset() {
      heights.clear();
    },
  };
}

export { createVirtualList };
