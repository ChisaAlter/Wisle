/**
 * Pure row grouping, render-budget slicing, and per-hunk eligibility helpers for DiffPanel.
 */
import { MAX_RENDERED_LINES } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ReviewHunk } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { toReviewHunk } from './review-hunks.ts'
import { isStaged, isUnstaged, type DiffFile, type GitStatusEntry } from './shell.ts'

/** The mounted-row ceiling across the whole panel; collapsed files never consume it. */
export const PANEL_RENDER_BUDGET = MAX_RENDERED_LINES

/** The number of rows above which files start collapsed so large diffs expand on demand. */
export const COLLAPSE_FILE_THRESHOLD = 8

/** Total initial hunk line threshold above which files start collapsed to keep panel opening responsive. */
export const COLLAPSE_LINE_THRESHOLD = 2000

/** Returns whether initial files should start collapsed based on row count or total hunk lines. */
export function shouldCollapseInitialFiles(rowCount: number, files: readonly DiffFile[]): boolean {
  if (rowCount > COLLAPSE_FILE_THRESHOLD) return true
  let totalLines = 0
  for (const file of files) {
    for (const hunk of file.hunks) {
      totalLines += hunk.lines.length
      if (totalLines > COLLAPSE_LINE_THRESHOLD) return true
    }
  }
  return false
}

/** Build a first-match index of diff files by relative path for O(1) row lookups. */
export function indexFilesByPath(files: readonly DiffFile[]): Map<string, DiffFile> {
  const byPath = new Map<string, DiffFile>()
  for (const file of files) {
    if (!byPath.has(file.path)) byPath.set(file.path, file)
  }
  return byPath
}

/** Which list section owns a displayed file row. */
export type DiffSection = 'staged' | 'unstaged' | 'combined'

/** Display row metadata used across staged, unstaged, and branch views. */
export interface VisibleDiffRow {
  key: string
  section: DiffSection
  path: string
  entry: GitStatusEntry | null
}

/** One open file's sliced hunks, budget flags, and original hunk lengths. */
export interface FileView {
  hunks: ReviewHunk[]
  truncated: boolean
  omitted: boolean
  sourceHunkLines: readonly number[]
}

/** Build a section-isolated row key so `MM` staged and unstaged entries never collide. */
export function rowKey(section: DiffSection, relativePath: string): string {
  return `${section}:${relativePath}`
}

/**
 * Resolve displayed rows in order across worktree (staged + unstaged) or combined/branch modes.
 * @param scope - active diff scope.
 * @param entries - porcelain entries, or `null` when unavailable.
 * @param staged - filtered staged porcelain entries.
 * @param unstaged - filtered unstaged porcelain entries.
 * @param files - top-level diff files.
 * @returns ordered row descriptors.
 */
export function buildVisibleRows(
  scope: 'worktree' | 'branch',
  entries: readonly GitStatusEntry[] | null,
  staged: readonly GitStatusEntry[],
  unstaged: readonly GitStatusEntry[],
  files: readonly DiffFile[],
): VisibleDiffRow[] {
  if (scope === 'worktree' && entries !== null) {
    return [
      ...staged.map(entry => ({
        key: rowKey('staged', entry.path),
        section: 'staged' as const,
        path: entry.path,
        entry,
      })),
      ...unstaged.map(entry => ({
        key: rowKey('unstaged', entry.path),
        section: 'unstaged' as const,
        path: entry.path,
        entry,
      })),
    ]
  }
  return files.map(file => ({
    key: rowKey('combined', file.path),
    section: 'combined' as const,
    path: file.path,
    entry: null,
  }))
}

/**
 * Look up the active `DiffFile` for a row, preferring section-specific on-demand fetches.
 * @param key - section row key (`staged:path` etc.).
 * @param relativePath - file path.
 * @param initialFiles - top-level diff response files.
 * @param sectionFiles - per-row cached single-file responses.
 * @returns resolved file metadata, or `undefined` when not yet loaded.
 */
export function resolveRowFile(
  key: string,
  relativePath: string,
  initialFiles: readonly DiffFile[],
  sectionFiles: Readonly<Record<string, DiffFile>>,
  initialFilesByPath?: ReadonlyMap<string, DiffFile>,
): DiffFile | undefined {
  return sectionFiles[key] ?? initialFilesByPath?.get(relativePath) ?? initialFiles.find(file => file.path === relativePath)
}

/**
 * Allocate the panel row budget across open rows in display order.
 * @param rows - displayed rows in order.
 * @param openKeys - currently expanded row keys.
 * @param initialFiles - top-level diff files.
 * @param sectionFiles - per-row cached single-file responses.
 * @returns map from row key to renderable `FileView`.
 */
export function buildFileViews(
  rows: readonly VisibleDiffRow[],
  openKeys: ReadonlySet<string>,
  initialFiles: readonly DiffFile[],
  sectionFiles: Readonly<Record<string, DiffFile>>,
  initialFilesByPath?: ReadonlyMap<string, DiffFile>,
): Map<string, FileView> {
  const byPath = initialFilesByPath ?? indexFilesByPath(initialFiles)
  const views = new Map<string, FileView>()
  let remaining = PANEL_RENDER_BUDGET
  for (const row of rows) {
    if (!openKeys.has(row.key)) continue
    const file = resolveRowFile(row.key, row.path, initialFiles, sectionFiles, byPath)
    if (file === undefined) continue
    const sourceHunkLines = file.hunks.map(hunk => hunk.lines.length)
    if (remaining === 0) {
      views.set(row.key, { hunks: [], truncated: false, omitted: true, sourceHunkLines })
      continue
    }
    const review: ReviewHunk[] = []
    let budgetLeft = remaining
    let truncated = false
    for (const hunk of file.hunks) {
      if (budgetLeft <= 0) {
        if (hunk.lines.length > 0) {
          truncated = true
          break
        }
        continue
      }
      const take = Math.min(hunk.lines.length, budgetLeft)
      if (take < hunk.lines.length) truncated = true
      review.push(toReviewHunk(hunk, take))
      budgetLeft -= take
    }
    remaining = budgetLeft
    views.set(row.key, {
      hunks: review,
      truncated,
      omitted: false,
      sourceHunkLines,
    })
  }
  return views
}

/** A keyboard-navigable target inside the diff panel (a specific hunk, or a file row without hunks). */
export interface DiffCursor {
  rowKey: string
  hunkIndex: number | null
}

/**
 * Resolve the initial hunk index when landing on `row`: `0` when the row has renderable hunks
 * (or known hunks while collapsed), or `null` when it has none.
 */
function initialHunkIndexForRow(
  row: VisibleDiffRow,
  fileViews: ReadonlyMap<string, FileView>,
  initialFiles: readonly DiffFile[],
  sectionFiles: Readonly<Record<string, DiffFile>>,
): number | null {
  const view = fileViews.get(row.key)
  if (view !== undefined) {
    return !view.omitted && view.hunks.length > 0 ? 0 : null
  }
  const file = resolveRowFile(row.key, row.path, initialFiles, sectionFiles)
  if (file !== undefined && file.binary !== true && file.tooLarge !== true && file.hunks.length > 0) {
    return 0
  }
  return null
}

/**
 * List keyboard-navigable hunk stops in display order across visible rows.
 * Open rows contribute each rendered hunk; collapsed rows contribute an entry stop so
 * stepping into them expands the file and focuses its first hunk.
 * @param rows - displayed rows in order.
 * @param fileViews - renderable views for open rows.
 * @param initialFiles - top-level diff files.
 * @param sectionFiles - per-row cached single-file responses.
 * @returns ordered hunk navigation stops.
 */
export function listNavigableHunks(
  rows: readonly VisibleDiffRow[],
  fileViews: ReadonlyMap<string, FileView>,
  initialFiles: readonly DiffFile[],
  sectionFiles: Readonly<Record<string, DiffFile>>,
): DiffCursor[] {
  const stops: DiffCursor[] = []
  for (const row of rows) {
    const view = fileViews.get(row.key)
    if (view !== undefined) {
      if (view.omitted) continue
      for (let index = 0; index < view.hunks.length; index += 1) {
        stops.push({ rowKey: row.key, hunkIndex: index })
      }
      continue
    }
    const file = resolveRowFile(row.key, row.path, initialFiles, sectionFiles)
    if (file === undefined) {
      stops.push({ rowKey: row.key, hunkIndex: null })
      continue
    }
    if (file.binary === true || file.tooLarge === true || file.hunks.length === 0) continue
    stops.push({ rowKey: row.key, hunkIndex: 0 })
  }
  return stops
}

/**
 * Step the active cursor to the next or previous navigable hunk, clamping at boundaries.
 * @param current - current cursor, or `null` when none is active yet.
 * @param direction - `1` for next hunk, `-1` for previous hunk.
 * @param rows - displayed rows in order.
 * @param stops - precomputed navigable hunk stops.
 * @returns next cursor, or `null` when there are no navigable hunks.
 */
export function stepHunkCursor(
  current: DiffCursor | null,
  direction: 1 | -1,
  rows: readonly VisibleDiffRow[],
  stops: readonly DiffCursor[],
): DiffCursor | null {
  const first = stops[0]
  const last = stops[stops.length - 1]
  if (first === undefined || last === undefined) return null
  if (current === null) return direction === 1 ? first : last
  const exactIndex = stops.findIndex(stop => stop.rowKey === current.rowKey && stop.hunkIndex === current.hunkIndex)
  if (exactIndex !== -1) {
    const nextIndex = Math.max(0, Math.min(stops.length - 1, exactIndex + direction))
    return stops[nextIndex] ?? null
  }
  const rowOrder = new Map(rows.map((row, index) => [row.key, index]))
  const currentOrder = rowOrder.get(current.rowKey)
  if (currentOrder === undefined) return direction === 1 ? first : last
  if (direction === 1) {
    return stops.find(stop => (rowOrder.get(stop.rowKey) ?? -1) > currentOrder) ?? last
  }
  for (let index = stops.length - 1; index >= 0; index -= 1) {
    const stop = stops[index]
    if (stop !== undefined && (rowOrder.get(stop.rowKey) ?? -1) < currentOrder) return stop
  }
  return first
}

/**
 * Step the active cursor to the next or previous visible file row, clamping at boundaries.
 * @param current - current cursor, or `null` when none is active yet.
 * @param direction - `1` for next file, `-1` for previous file.
 * @param rows - displayed rows in order.
 * @param fileViews - renderable views for open rows.
 * @param initialFiles - top-level diff files.
 * @param sectionFiles - per-row cached single-file responses.
 * @returns next cursor, or `null` when there are no visible rows.
 */
export function stepFileCursor(
  current: DiffCursor | null,
  direction: 1 | -1,
  rows: readonly VisibleDiffRow[],
  fileViews: ReadonlyMap<string, FileView>,
  initialFiles: readonly DiffFile[],
  sectionFiles: Readonly<Record<string, DiffFile>>,
): DiffCursor | null {
  if (rows.length === 0) return null
  let targetIndex: number
  if (current === null) {
    targetIndex = direction === 1 ? 0 : rows.length - 1
  } else {
    const currentIndex = rows.findIndex(row => row.key === current.rowKey)
    if (currentIndex === -1) {
      targetIndex = direction === 1 ? 0 : rows.length - 1
    } else {
      targetIndex = Math.max(0, Math.min(rows.length - 1, currentIndex + direction))
    }
  }
  const targetRow = rows[targetIndex]
  if (targetRow === undefined) return null
  return {
    rowKey: targetRow.key,
    hunkIndex: initialHunkIndexForRow(targetRow, fileViews, initialFiles, sectionFiles),
  }
}

/**
 * Reconcile the active cursor after a diff reload or hunk staging operation.
 * Clamps hunk index within the same file, or falls back to the next remaining hunk or file.
 * @param current - current cursor, or `null` when keyboard focus has not been activated.
 * @param rows - displayed rows in order.
 * @param fileViews - renderable views for open rows.
 * @param initialFiles - top-level diff files.
 * @param sectionFiles - per-row cached single-file responses.
 * @returns reconciled cursor, or `null` when no rows remain or cursor was inactive.
 */
export function reconcileDiffCursor(
  current: DiffCursor | null,
  rows: readonly VisibleDiffRow[],
  fileViews: ReadonlyMap<string, FileView>,
  initialFiles: readonly DiffFile[],
  sectionFiles: Readonly<Record<string, DiffFile>>,
): DiffCursor | null {
  const firstRow = rows[0]
  if (current === null || firstRow === undefined) return null
  const matchingRow = rows.find(row => row.key === current.rowKey)
  if (matchingRow !== undefined) {
    const view = fileViews.get(matchingRow.key)
    if (view !== undefined) {
      if (view.omitted || view.hunks.length === 0) {
        return { rowKey: matchingRow.key, hunkIndex: null }
      }
      const nextHunkIndex = Math.max(0, Math.min(current.hunkIndex ?? 0, view.hunks.length - 1))
      return { rowKey: matchingRow.key, hunkIndex: nextHunkIndex }
    }
    return current
  }
  const stops = listNavigableHunks(rows, fileViews, initialFiles, sectionFiles)
  const firstStop = stops[0]
  if (firstStop !== undefined) return firstStop
  return {
    rowKey: firstRow.key,
    hunkIndex: initialHunkIndexForRow(firstRow, fileViews, initialFiles, sectionFiles),
  }
}

/** Return true for unmerged Git porcelain states where index patching is unsafe. */
export function isConflictEntry(xy: string): boolean {
  return xy.includes('U') || xy === 'AA' || xy === 'DD'
}

/**
 * Determine whether expanding `row` requires an on-demand single-file `gitDiff` fetch.
 * @param row - target displayed row.
 * @param initialFile - matching file from the initial bulk diff, if any.
 * @param truncated - whether the bulk diff was truncated by size limit.
 * @param totalFiles - file count returned by the initial bulk diff.
 * @param scope - active diff scope.
 */
export function needsSingleFileFetch(
  row: VisibleDiffRow,
  initialFile: DiffFile | undefined,
  truncated: boolean,
  totalFiles: number,
  scope: 'worktree' | 'branch',
): boolean {
  if (scope === 'worktree' && row.section !== 'combined' && row.entry !== null) {
    if (isStaged(row.entry.xy) && isUnstaged(row.entry.xy)) return true
  }
  return truncated || totalFiles > COLLAPSE_FILE_THRESHOLD || initialFile === undefined
}

/**
 * Check whether a single hunk can be safely staged/unstaged with `git apply --cached`.
 * Rejects branch diffs, missing IPC ops, truncated/binary/oversized files, unmerged conflicts,
 * untracked (`??`) placeholders, and staged/unstaged `added`/`deleted` status mismatches.
 */
export function canPatchSingleHunk(options: {
  scope: 'worktree' | 'branch'
  section: DiffSection
  entry: GitStatusEntry | null
  file: DiffFile
  view: FileView
  hunkIndex: number
  renderedHunk: ReviewHunk
  hasStagePatch: boolean
  hasUnstagePatch: boolean
  hasSectionFile: boolean
}): boolean {
  const { scope, section, entry, file, view, hunkIndex, renderedHunk, hasStagePatch, hasUnstagePatch, hasSectionFile } = options
  if (scope !== 'worktree' || entry === null || section === 'combined') return false
  if (section === 'staged' && !hasUnstagePatch) return false
  if (section === 'unstaged' && !hasStagePatch) return false
  if (view.truncated || view.omitted) return false
  if (file.binary === true || file.tooLarge === true) return false
  if (view.sourceHunkLines[hunkIndex] !== renderedHunk.lines.length) return false
  if (isConflictEntry(entry.xy)) return false
  if (entry.xy === '??') return false
  if (isStaged(entry.xy) && isUnstaged(entry.xy) && !hasSectionFile) return false
  if (section === 'unstaged' && (file.status === 'added' || entry.xy === 'AD' || entry.xy === 'RD')) return false
  if (section === 'staged' && file.status === 'deleted' && isUnstaged(entry.xy)) return false
  return true
}
