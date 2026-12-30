/** Modular code editor surface: line gutter, tiered async syntax highlight, Tab/Enter ergonomics, and in-file Ctrl/Cmd+F find. */
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type SyntheticEvent,
} from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutline14,
  IconChevronUpOutline14,
  IconCloseOutline16,
  Input,
  Tooltip,
  languageForPath,
  useCodeHighlighter,
  type CodeHighlighter,
  type HighlightSpan,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  applyEnterIndent,
  applyTabIndent,
  findAllMatches,
  lineNumberAtOffset,
  replaceAllMatches,
  replaceMatchRange,
  selectHighlightTier,
  splitLineSpansWithMatches,
  type TextMatchRange,
} from './codeEditorHelpers.ts'
import { resolveCenteredFileLineScrollTop } from './fileLineReveal.ts'
import { LineHeightIndex } from './lineHeightIndex.ts'
import { NS } from './locales.ts'
import css from './CodeEditorSurface.module.css'

const MAX_RENDERED_FIND_MARKS = 10_000
/** Debounce window before re-tokenizing syntax highlighting after edits. */
export const HIGHLIGHT_DEBOUNCE_MS = 150
const VIRTUALIZE_MIN_LINES = 100
const WRAP_OVERSCAN_PX = 200
const WRAP_HEAD_FALLBACK_LINES = 50
const WRAP_MAX_OFFSCREEN_DIRTY_LINES = 32
const WRAP_TARGET_WINDOW_RADIUS = 32
/** Hard cap on synchronous off-screen `.wrapMeasure` DOM probes per measurement pass. */
export const WRAP_MAX_SYNC_PROBES = 256
const DEFAULT_WRAP_LINE_HEIGHT_PX = 20

interface HighlightCacheEntry {
  readonly relativePath: string
  readonly highlight: CodeHighlighter
  readonly value: string
  readonly lines: readonly string[]
  readonly spans: HighlightSpan[][] | undefined
}

function commonLineWindow(
  prevLines: readonly string[],
  nextLines: readonly string[],
): { readonly prefix: number; readonly suffix: number } {
  const maxCommon = Math.min(prevLines.length, nextLines.length)
  let prefix = 0
  while (prefix < maxCommon && prevLines[prefix] === nextLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    prefix + suffix < maxCommon
    && prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return { prefix, suffix }
}

function reuseUnchangedLineSpans(
  prevLines: readonly string[],
  prevSpans: readonly (readonly HighlightSpan[])[] | undefined,
  nextLines: readonly string[],
): (readonly HighlightSpan[] | undefined)[] | undefined {
  if (prevSpans === undefined) return undefined
  const { prefix, suffix } = commonLineWindow(prevLines, nextLines)
  if (prefix === 0 && suffix === 0) return undefined
  const partial: (readonly HighlightSpan[] | undefined)[] = new Array(nextLines.length)
  for (let index = 0; index < prefix; index += 1) {
    partial[index] = prevSpans[index]
  }
  for (let index = 0; index < suffix; index += 1) {
    partial[nextLines.length - 1 - index] = prevSpans[prevLines.length - 1 - index]
  }
  return partial
}

function findFirstMatchIndexAtOrAfter(
  matches: readonly TextMatchRange[],
  offset: number,
): number {
  let low = 0
  let high = matches.length
  while (low < high) {
    const mid = (low + high) >> 1
    const match = matches[mid]
    if (match !== undefined && match.end <= offset) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

/** Imperative controls exposed by {@link CodeEditorSurface} for host shortcuts and reveal sync. */
export interface CodeEditorSurfaceHandle {
  /** Open or focus the in-file find bar. */
  openFind(): void
  /** Open or focus the in-file find & replace bar. */
  openReplace(): void
  /** Close the in-file find bar and return focus to the editor textarea. */
  closeFind(): void
  /** Center a one-based line without changing the selection. */
  revealLine(line: number): void
}

/** Props for {@link CodeEditorSurface}. */
export interface CodeEditorSurfaceProps {
  /** Controlled editor value. */
  value: string
  /** Workspace-relative path used for accessible label and language grammar resolution. */
  relativePath: string
  /** Whether soft word wrapping is active. */
  wordWrap: boolean
  /** Whether the surface is read-only (e.g. remote read-only file previews). */
  readOnly?: boolean | undefined
  /** Localized copy resolver from the `files` namespace. */
  t: PropsLocale<typeof NS>['t']
  /** Optional ref forwarded to the underlying `<textarea>` element. */
  textareaRef?: Ref<HTMLTextAreaElement> | undefined
  /** Optional ref receiving {@link CodeEditorSurfaceHandle} controls. */
  surfaceRef?: Ref<CodeEditorSurfaceHandle> | undefined
  /** Controlled value change handler. */
  onChange: (nextValue: string) => void
  /** Optional keydown hook called ahead of built-in editor shortcuts. */
  onKeyDown?: ((event: KeyboardEvent<HTMLTextAreaElement>) => void) | undefined
  /** Optional selection event handler forwarded from the textarea. */
  onSelect?: ((event: SyntheticEvent<HTMLTextAreaElement>) => void) | undefined
  /** Optional callback invoked when programmatic edits adjust a non-collapsed selection. */
  onSelectionSync?: ((textarea: HTMLTextAreaElement) => void) | undefined
  /** Optional notification fired whenever the find bar opens or closes. */
  onFindOpenChange?: ((open: boolean) => void) | undefined
}

interface PendingSelection {
  readonly value: string
  readonly start: number
  readonly end: number
  readonly syncSelection: boolean
}

function isFindShortcut(event: KeyboardEvent<HTMLElement>): boolean {
  return (event.ctrlKey || event.metaKey)
    && !event.altKey
    && !event.shiftKey
    && !event.nativeEvent.isComposing
    && event.key.toLowerCase() === 'f'
}

function isReplaceShortcut(event: KeyboardEvent<HTMLElement>): boolean {
  return (event.ctrlKey || event.metaKey)
    && !event.altKey
    && !event.shiftKey
    && !event.nativeEvent.isComposing
    && event.key.toLowerCase() === 'h'
}

/**
 * Code editor surface backed by a real controlled `<textarea>` with a scroll-synced
 * virtualized line gutter, tiered async Shiki syntax highlighting overlay,
 * indentation ergonomics, and an accessible in-file `Ctrl/Cmd+F` find bar.
 * @param props - editor state, path, wrap flag, locale, and callbacks.
 * @returns the composed editor surface element.
 */
export function CodeEditorSurface({
  value,
  relativePath,
  wordWrap,
  readOnly = false,
  t,
  textareaRef,
  surfaceRef,
  onChange,
  onKeyDown,
  onSelect,
  onSelectionSync,
  onFindOpenChange,
}: CodeEditorSurfaceProps): ReactNode {
  const localTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)
  const highlightRef = useRef<HTMLPreElement | null>(null)
  const wrapMeasureRef = useRef<HTMLDivElement | null>(null)
  const gutterTopSpacerRef = useRef<HTMLDivElement | null>(null)
  const gutterBottomSpacerRef = useRef<HTMLDivElement | null>(null)
  const highlightTopSpacerRef = useRef<HTMLDivElement | null>(null)
  const highlightBottomSpacerRef = useRef<HTMLDivElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const replaceInputRef = useRef<HTMLInputElement | null>(null)
  const gutterLineRefs = useRef<(HTMLDivElement | null)[]>([])
  const highlightLineRefs = useRef<(HTMLDivElement | null)[]>([])
  const pendingSelectionRef = useRef<PendingSelection | null>(null)
  const pendingRevealFirstMatchRef = useRef(false)
  const activeLineRef = useRef(1)
  const prevLinesRef = useRef<readonly string[]>([])
  const cachedWrapHeightsRef = useRef<(number | undefined)[]>([])
  const lineHeightIndexRef = useRef(new LineHeightIndex(0, DEFAULT_WRAP_LINE_HEIGHT_PX))
  const wrapDirtyAllRef = useRef(true)
  const lastWrapWidthRef = useRef(-1)
  const lastWordWrapRef = useRef(wordWrap)
  const dirtyWrapRangeRef = useRef<{ readonly start: number; readonly end: number } | null>(null)
  const scrollMeasureFrameRef = useRef<number | null>(null)

  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const onSelectionSyncRef = useRef(onSelectionSync)
  onSelectionSyncRef.current = onSelectionSync
  const onFindOpenChangeRef = useRef(onFindOpenChange)
  onFindOpenChangeRef.current = onFindOpenChange

  const attachTextarea = useCallback((element: HTMLTextAreaElement | null): void => {
    localTextareaRef.current = element
    if (typeof textareaRef === 'function') {
      textareaRef(element)
    } else if (textareaRef != null) {
      (textareaRef as { current: HTMLTextAreaElement | null }).current = element
    }
  }, [textareaRef])

  const [findOpen, setFindOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findFocusTarget, setFindFocusTarget] = useState<'find' | 'replace'>('find')
  const [findQuery, setFindQuery] = useState('')
  const [replaceValue, setReplaceValue] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [activeMatchIndex, setActiveMatchIndex] = useState(0)
  const [tabMovesFocus, setTabMovesFocus] = useState(false)
  const [tabModeStatus, setTabModeStatus] = useState('')
  const tabHintId = useId()

  const lines = useMemo(() => value.split('\n'), [value])
  const lineStartOffsets = useMemo(() => {
    const offsets = new Uint32Array(lines.length)
    let offset = 0
    for (let index = 0; index < lines.length; index += 1) {
      offsets[index] = offset
      offset += (lines[index]?.length ?? 0) + 1
    }
    return offsets
  }, [lines])

  gutterLineRefs.current.length = lines.length
  highlightLineRefs.current.length = lines.length

  const isVirtualized = lines.length > VIRTUALIZE_MIN_LINES
  const [visibleRange, setVisibleRange] = useState<readonly [number, number]>(() => [
    0,
    Math.min(Math.max(0, lines.length - 1), WRAP_HEAD_FALLBACK_LINES - 1),
  ])
  const visibleRangeRef = useRef<readonly [number, number]>(visibleRange)
  visibleRangeRef.current = visibleRange

  const updateVisibleRange = useCallback((nextStart: number, nextEnd: number): void => {
    const current = visibleRangeRef.current
    if (current[0] === nextStart && current[1] === nextEnd) return
    const next: readonly [number, number] = [nextStart, nextEnd]
    visibleRangeRef.current = next
    setVisibleRange(next)
  }, [])

  const applyActiveGutterLine = useCallback((nextLine: number): void => {
    const clamped = Math.min(Math.max(1, nextLine), Math.max(1, lines.length))
    const prev = activeLineRef.current
    activeLineRef.current = clamped
    const activeClass = css.gutterLineActive
    if (prev !== clamped) {
      const prevEl = gutterLineRefs.current[prev - 1]
      if (prevEl !== undefined && prevEl !== null) {
        if (activeClass !== undefined) prevEl.classList.remove(activeClass)
        prevEl.removeAttribute('data-active')
      }
    }
    const nextEl = gutterLineRefs.current[clamped - 1]
    if (nextEl !== undefined && nextEl !== null) {
      if (activeClass !== undefined) nextEl.classList.add(activeClass)
      nextEl.setAttribute('data-active', 'true')
    }
  }, [lines.length])

  const syncSpacerHeights = useCallback((start: number, end: number): void => {
    const index = lineHeightIndexRef.current
    const topPx = isVirtualized && start > 0 ? index.getOffset(start) : 0
    const bottomPx = isVirtualized && end >= 0 && end < lines.length - 1
      ? Math.max(0, index.getTotalHeight() - index.getOffset(end + 1))
      : 0
    const topStyle = `${topPx}px`
    const bottomStyle = `${bottomPx}px`
    if (gutterTopSpacerRef.current !== null && gutterTopSpacerRef.current.style.height !== topStyle) {
      gutterTopSpacerRef.current.style.height = topStyle
    }
    if (gutterBottomSpacerRef.current !== null && gutterBottomSpacerRef.current.style.height !== bottomStyle) {
      gutterBottomSpacerRef.current.style.height = bottomStyle
    }
    if (highlightTopSpacerRef.current !== null && highlightTopSpacerRef.current.style.height !== topStyle) {
      highlightTopSpacerRef.current.style.height = topStyle
    }
    if (highlightBottomSpacerRef.current !== null && highlightBottomSpacerRef.current.style.height !== bottomStyle) {
      highlightBottomSpacerRef.current.style.height = bottomStyle
    }
  }, [isVirtualized, lines.length])

  const language = useMemo(() => languageForPath(relativePath), [relativePath])
  const highlight = useCodeHighlighter(language)
  const highlightTier = useMemo(
    () => selectHighlightTier(value, language),
    [value, language],
  )

  const committedHighlightRef = useRef<HighlightCacheEntry | null>(null)
  const [debouncedHighlight, setDebouncedHighlight] = useState<HighlightCacheEntry | null>(null)

  const immediateBootEntry = useMemo<HighlightCacheEntry | null>(() => {
    if (highlightTier !== 'immediate') return null
    const committed = committedHighlightRef.current
    const sameContext = committed !== null
      && committed.relativePath === relativePath
      && committed.highlight === highlight
      && committed.value !== ''
    if (sameContext) return null
    const spans = highlight(value)
    return { relativePath, highlight, value, lines, spans }
  }, [highlightTier, highlight, relativePath, value, lines])

  useLayoutEffect(() => {
    if (immediateBootEntry !== null) {
      committedHighlightRef.current = immediateBootEntry
    }
  }, [immediateBootEntry])

  useEffect(() => {
    if (highlightTier === 'plain') {
      committedHighlightRef.current = null
      setDebouncedHighlight(null)
      return
    }
    const currentCommitted = committedHighlightRef.current
    if (
      currentCommitted !== null
      && currentCommitted.relativePath === relativePath
      && currentCommitted.highlight === highlight
      && currentCommitted.value === value
    ) {
      return
    }
    if (immediateBootEntry !== null && immediateBootEntry.value === value) {
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      const spans = highlight(value)
      const entry: HighlightCacheEntry = { relativePath, highlight, value, lines, spans }
      committedHighlightRef.current = entry
      setDebouncedHighlight(entry)
    }, HIGHLIGHT_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [highlightTier, highlight, relativePath, value, lines, immediateBootEntry])

  const activeSpans: readonly (readonly HighlightSpan[] | undefined)[] | undefined = useMemo(() => {
    if (highlightTier === 'plain') return undefined
    if (immediateBootEntry !== null && immediateBootEntry.value === value) {
      return immediateBootEntry.spans
    }
    if (
      debouncedHighlight !== null
      && debouncedHighlight.relativePath === relativePath
      && debouncedHighlight.highlight === highlight
      && debouncedHighlight.value === value
    ) {
      return debouncedHighlight.spans
    }
    const committed = committedHighlightRef.current
    if (
      committed !== null
      && committed.relativePath === relativePath
      && committed.highlight === highlight
    ) {
      if (committed.value === value) return committed.spans
      return reuseUnchangedLineSpans(committed.lines, committed.spans, lines)
    }
    return undefined
  }, [highlightTier, immediateBootEntry, debouncedHighlight, relativePath, highlight, value, lines])

  const matches = useMemo(
    () => (findOpen ? findAllMatches(value, findQuery, caseSensitive) : []),
    [findOpen, value, findQuery, caseSensitive],
  )
  const safeActiveMatchIndex = matches.length === 0
    ? 0
    : Math.min(activeMatchIndex, matches.length - 1)

  const measureWrapLines = useCallback((includeDirty: boolean, targetMaxIndex?: number): void => {
    const textarea = localTextareaRef.current
    const gutterNodes = gutterLineRefs.current
    const highlightNodes = highlightLineRefs.current
    if (textarea === null || !wordWrap) return

    const lineCount = lines.length
    const cached = cachedWrapHeightsRef.current
    const index = lineHeightIndexRef.current
    cached.length = lineCount

    const parsedLineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight)
    const defaultLineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : DEFAULT_WRAP_LINE_HEIGHT_PX

    if (index.getCount() !== lineCount || index.getDefaultHeight() !== defaultLineHeight) {
      index.reset(lineCount, defaultLineHeight, cached)
    }

    const [visStart, visEnd] = index.findVisibleRange(
      textarea.scrollTop,
      textarea.clientHeight,
      WRAP_OVERSCAN_PX,
      WRAP_HEAD_FALLBACK_LINES,
    )

    const seen = new Set<number>()
    const mountedIndices: number[] = []
    const unmountedIndices: number[] = []
    const enqueueMeasure = (idx: number): boolean => {
      if (idx < 0 || idx >= lineCount || cached[idx] !== undefined || seen.has(idx)) return true
      const lineNode = highlightNodes[idx]
      if (lineNode !== undefined && lineNode !== null) {
        seen.add(idx)
        mountedIndices.push(idx)
        return true
      }
      if (unmountedIndices.length >= WRAP_MAX_SYNC_PROBES) return false
      seen.add(idx)
      unmountedIndices.push(idx)
      return true
    }

    for (let idx = visStart; idx <= visEnd; idx += 1) {
      if (!enqueueMeasure(idx)) break
    }

    if (targetMaxIndex !== undefined && targetMaxIndex >= 0 && targetMaxIndex < lineCount) {
      enqueueMeasure(targetMaxIndex)
      const targetStart = Math.max(0, targetMaxIndex - WRAP_TARGET_WINDOW_RADIUS)
      const targetEnd = Math.min(lineCount - 1, targetMaxIndex + WRAP_TARGET_WINDOW_RADIUS)
      for (let idx = targetStart; idx <= targetEnd; idx += 1) {
        if (!enqueueMeasure(idx)) break
      }
    }

    if (includeDirty) {
      const dirty = dirtyWrapRangeRef.current
      if (dirty !== null) {
        const dirtySpan = dirty.end - dirty.start
        if (dirtySpan > 0 && dirtySpan <= WRAP_MAX_OFFSCREEN_DIRTY_LINES) {
          for (let idx = dirty.start; idx < dirty.end; idx += 1) {
            if (!enqueueMeasure(idx)) break
          }
        }
        dirtyWrapRangeRef.current = null
      }
    }

    // Only backfill all skipped lines `0..skippedMax` when the unmeasured prefix
    // fits within the remaining synchronous probe budget; for far jumps in large
    // files, keep estimated heights on skipped lines and measure progressively.
    const skippedMax = Math.min(
      lineCount - 1,
      Math.max(visStart - 1, targetMaxIndex ?? -1),
    )
    const remainingBudget = WRAP_MAX_SYNC_PROBES - unmountedIndices.length
    if (skippedMax >= 0 && remainingBudget > 0) {
      const skippedMounted: number[] = []
      const skippedUnmounted: number[] = []
      let fitsBudget = true
      for (let idx = 0; idx <= skippedMax; idx += 1) {
        if (cached[idx] !== undefined || seen.has(idx)) continue
        const lineNode = highlightNodes[idx]
        if (lineNode !== undefined && lineNode !== null) {
          skippedMounted.push(idx)
        } else {
          if (skippedUnmounted.length >= remainingBudget) {
            fitsBudget = false
            break
          }
          skippedUnmounted.push(idx)
        }
      }
      if (fitsBudget) {
        for (const idx of skippedMounted) enqueueMeasure(idx)
        for (const idx of skippedUnmounted) enqueueMeasure(idx)
      }
    }

    let heightsChanged = false
    const measuredCount = mountedIndices.length + unmountedIndices.length
    if (measuredCount > 0) {
      const measuredValues = new Map<number, number>()
      for (const idx of mountedIndices) {
        const lineNode = highlightNodes[idx]
        measuredValues.set(idx, lineNode === undefined || lineNode === null ? 0 : lineNode.getBoundingClientRect().height)
      }

      if (unmountedIndices.length > 0) {
        const mirror = wrapMeasureRef.current
        if (mirror !== null) {
          const fragment = document.createDocumentFragment()
          const probes: { readonly idx: number; readonly el: HTMLDivElement }[] = []
          for (const idx of unmountedIndices) {
            const probe = document.createElement('div')
            probe.className = css.highlightLine ?? ''
            probe.setAttribute('data-code-line', String(idx + 1))
            probe.textContent = lines[idx] ?? ''
            fragment.appendChild(probe)
            probes.push({ idx, el: probe })
          }
          mirror.textContent = ''
          mirror.appendChild(fragment)
          for (const probe of probes) {
            measuredValues.set(probe.idx, probe.el.getBoundingClientRect().height)
          }
          mirror.textContent = ''
        } else {
          for (const idx of unmountedIndices) {
            measuredValues.set(idx, defaultLineHeight)
          }
        }
      }

      for (const [idx, measured] of measuredValues) {
        cached[idx] = measured
        if (index.setHeight(idx, measured)) {
          heightsChanged = true
        }
      }
    }

    const [nextStart, nextEnd] = index.findVisibleRange(
      textarea.scrollTop,
      textarea.clientHeight,
      WRAP_OVERSCAN_PX,
      WRAP_HEAD_FALLBACK_LINES,
    )
    if (isVirtualized) {
      updateVisibleRange(nextStart, nextEnd)
    }

    const loopStart = isVirtualized ? Math.min(visStart, nextStart) : 0
    const loopEnd = isVirtualized ? Math.max(visEnd, nextEnd) : lineCount - 1
    for (let idx = loopStart; idx <= loopEnd; idx += 1) {
      const node = gutterNodes[idx]
      if (node === undefined || node === null) continue
      const height = cached[idx]
      const target = height !== undefined && height > 0 ? `${height}px` : ''
      if (node.style.height !== target) node.style.height = target
    }

    syncSpacerHeights(nextStart, nextEnd)

    if (heightsChanged || measuredCount > 0) {
      if (gutterRef.current !== null) gutterRef.current.scrollTop = textarea.scrollTop
      if (highlightRef.current !== null) highlightRef.current.scrollTop = textarea.scrollTop
    }
  }, [isVirtualized, lines, syncSpacerHeights, updateVisibleRange, wordWrap])

  const syncGeometry = useCallback((widthChanged = false): void => {
    const textarea = localTextareaRef.current
    const highlightEl = highlightRef.current
    const gutterEl = gutterRef.current
    if (textarea === null || highlightEl === null || gutterEl === null) return

    const clientWidth = textarea.clientWidth
    const clientHeight = textarea.clientHeight
    const scrollbarHeight = Math.max(0, textarea.offsetHeight - clientHeight)

    highlightEl.style.width = clientWidth > 0 ? `${clientWidth}px` : ''
    highlightEl.style.height = clientHeight > 0 ? `${clientHeight}px` : ''
    if (wrapMeasureRef.current !== null) {
      wrapMeasureRef.current.style.width = clientWidth > 0 ? `${clientWidth}px` : ''
    }
    gutterEl.style.paddingBottom = scrollbarHeight > 0 ? `${12 + scrollbarHeight}px` : ''

    const parsedLineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight)
    const defaultLineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : DEFAULT_WRAP_LINE_HEIGHT_PX

    const gutterNodes = gutterLineRefs.current
    if (!wordWrap) {
      for (let idx = 0; idx < gutterNodes.length; idx += 1) {
        const node = gutterNodes[idx]
        if (node !== undefined && node !== null && node.style.height !== '') {
          node.style.height = ''
        }
      }
      cachedWrapHeightsRef.current = []
      lineHeightIndexRef.current.reset(lines.length, defaultLineHeight)
      prevLinesRef.current = lines
      wrapDirtyAllRef.current = true
      lastWordWrapRef.current = false
      dirtyWrapRangeRef.current = null
      if (isVirtualized) {
        const [nextStart, nextEnd] = lineHeightIndexRef.current.findVisibleRange(
          textarea.scrollTop,
          clientHeight,
          WRAP_OVERSCAN_PX,
          WRAP_HEAD_FALLBACK_LINES,
        )
        updateVisibleRange(nextStart, nextEnd)
        syncSpacerHeights(nextStart, nextEnd)
      }
      return
    }

    const wrapToggledOn = !lastWordWrapRef.current
    lastWordWrapRef.current = true
    if (widthChanged || (lastWrapWidthRef.current !== -1 && clientWidth !== lastWrapWidthRef.current)) {
      wrapDirtyAllRef.current = true
    }
    lastWrapWidthRef.current = clientWidth

    const prevLines = prevLinesRef.current
    if (wrapToggledOn || wrapDirtyAllRef.current || prevLines.length === 0) {
      cachedWrapHeightsRef.current = new Array(lines.length).fill(undefined)
      dirtyWrapRangeRef.current = null
      wrapDirtyAllRef.current = false
    } else if (prevLines !== lines) {
      const { prefix, suffix } = commonLineWindow(prevLines, lines)
      const prevHeights = cachedWrapHeightsRef.current
      const nextHeights = new Array<number | undefined>(lines.length)
      for (let idx = 0; idx < prefix; idx += 1) {
        nextHeights[idx] = prevHeights[idx]
      }
      for (let idx = 0; idx < suffix; idx += 1) {
        nextHeights[lines.length - 1 - idx] = prevHeights[prevLines.length - 1 - idx]
      }
      cachedWrapHeightsRef.current = nextHeights
      const dirtyStart = prefix
      const dirtyEnd = lines.length - suffix
      dirtyWrapRangeRef.current = dirtyEnd > dirtyStart ? { start: dirtyStart, end: dirtyEnd } : null
    }
    prevLinesRef.current = lines

    lineHeightIndexRef.current.reset(lines.length, defaultLineHeight, cachedWrapHeightsRef.current)
    measureWrapLines(true)
  }, [isVirtualized, lines, measureWrapLines, syncSpacerHeights, updateVisibleRange, wordWrap])

  const syncScroll = useCallback((): void => {
    const textarea = localTextareaRef.current
    if (textarea === null) return
    if (gutterRef.current !== null) gutterRef.current.scrollTop = textarea.scrollTop
    if (highlightRef.current !== null) {
      highlightRef.current.scrollTop = textarea.scrollTop
      highlightRef.current.scrollLeft = textarea.scrollLeft
    }
    if (isVirtualized) {
      const [nextStart, nextEnd] = lineHeightIndexRef.current.findVisibleRange(
        textarea.scrollTop,
        textarea.clientHeight,
        WRAP_OVERSCAN_PX,
        WRAP_HEAD_FALLBACK_LINES,
      )
      updateVisibleRange(nextStart, nextEnd)
      syncSpacerHeights(nextStart, nextEnd)
    }
    if (wordWrap && scrollMeasureFrameRef.current === null && typeof requestAnimationFrame === 'function') {
      scrollMeasureFrameRef.current = requestAnimationFrame(() => {
        scrollMeasureFrameRef.current = null
        measureWrapLines(false)
      })
    }
  }, [isVirtualized, measureWrapLines, syncSpacerHeights, updateVisibleRange, wordWrap])

  useEffect(() => () => {
    if (scrollMeasureFrameRef.current !== null) {
      cancelAnimationFrame(scrollMeasureFrameRef.current)
      scrollMeasureFrameRef.current = null
    }
  }, [])

  useEffect(() => {
    wrapDirtyAllRef.current = true
    lastWrapWidthRef.current = -1
  }, [relativePath])

  useLayoutEffect(() => {
    syncGeometry()
    syncScroll()
    applyActiveGutterLine(activeLineRef.current)
  }, [lines.length, value, wordWrap, findOpen, replaceOpen, syncGeometry, syncScroll, applyActiveGutterLine])

  useEffect(() => {
    const textarea = localTextareaRef.current
    if (textarea === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const widthChanged = textarea.clientWidth !== lastWrapWidthRef.current
      syncGeometry(widthChanged)
      syncScroll()
    })
    observer.observe(textarea)
    return () => {
      observer.disconnect()
    }
  }, [syncGeometry, syncScroll])

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current
    const textarea = localTextareaRef.current
    if (pending === null || textarea === null || pending.value !== value) return
    pendingSelectionRef.current = null
    textarea.setSelectionRange(pending.start, pending.end)
    applyActiveGutterLine(lineNumberAtOffset(value, pending.start))
    if (pending.syncSelection) onSelectionSyncRef.current?.(textarea)
  }, [applyActiveGutterLine, value])

  useLayoutEffect(() => {
    if (!findOpen) return
    const input = findFocusTarget === 'replace' && replaceOpen
      ? replaceInputRef.current ?? findInputRef.current
      : findInputRef.current
    if (input === null) return
    input.focus()
    input.select()
  }, [findOpen, replaceOpen, findFocusNonce, findFocusTarget])

  const revealLine = useCallback((targetLine: number): void => {
    const textarea = localTextareaRef.current
    if (textarea === null) return
    const targetIndex = targetLine - 1
    if (wordWrap) {
      measureWrapLines(false, targetIndex)
    }

    const lineEl = highlightLineRefs.current[targetIndex]
    const computed = window.getComputedStyle(textarea)
    const parsedLineHeight = Number.parseFloat(computed.lineHeight)
    const lineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : DEFAULT_WRAP_LINE_HEIGHT_PX
    const parsedPaddingTop = Number.parseFloat(computed.paddingTop)
    const topInset = Number.isFinite(parsedPaddingTop) ? parsedPaddingTop : 0
    const index = lineHeightIndexRef.current
    const hasIndex = wordWrap && index.getCount() === lines.length
    const rectHeight = hasIndex ? index.getHeight(targetIndex) : (lineEl?.getBoundingClientRect().height ?? 0)
    const measuredTop = hasIndex
      ? index.getOffset(targetIndex)
      : lineEl !== undefined && lineEl !== null && lineEl.offsetHeight > 0
        ? Math.max(0, lineEl.offsetTop - topInset)
        : targetIndex * lineHeight
    const measuredHeight = rectHeight > 0 ? rectHeight : lineHeight
    const rect = textarea.getBoundingClientRect()

    textarea.scrollTop = resolveCenteredFileLineScrollTop({
      scrollTop: textarea.scrollTop,
      scrollHeight: textarea.scrollHeight,
      viewportTop: rect.top,
      viewportHeight: textarea.clientHeight,
      fileTop: topInset,
      estimatedLine: { top: measuredTop, height: measuredHeight },
    })
    syncScroll()
  }, [lines.length, measureWrapLines, syncScroll, wordWrap])

  const revealMatch = useCallback((match: TextMatchRange): void => {
    const textarea = localTextareaRef.current
    if (textarea === null) return
    textarea.setSelectionRange(match.start, match.end)
    const targetLine = lineNumberAtOffset(value, match.start)
    applyActiveGutterLine(targetLine)
    revealLine(targetLine)
  }, [applyActiveGutterLine, revealLine, value])

  useLayoutEffect(() => {
    if (!pendingRevealFirstMatchRef.current) return
    pendingRevealFirstMatchRef.current = false
    const first = matches[0]
    if (first !== undefined) revealMatch(first)
  }, [matches, revealMatch])

  const seedFindFromSelection = useCallback((): string => {
    const textarea = localTextareaRef.current
    if (findOpen || textarea === null) return findQuery
    const start = Math.min(textarea.selectionStart, textarea.selectionEnd)
    const end = Math.max(textarea.selectionStart, textarea.selectionEnd)
    const selected = value.slice(start, end)
    if (selected !== '' && !selected.includes('\n') && selected.length <= 200) {
      const seededMatches = findAllMatches(value, selected, caseSensitive)
      const selectedIndex = seededMatches.findIndex(m => m.start === start && m.end === end)
      setFindQuery(selected)
      setActiveMatchIndex(selectedIndex >= 0 ? selectedIndex : 0)
      return selected
    }
    return findQuery
  }, [caseSensitive, findOpen, findQuery, value])

  const openFind = useCallback((): void => {
    seedFindFromSelection()
    setFindOpen(true)
    setFindFocusTarget('find')
    setFindFocusNonce(count => count + 1)
    onFindOpenChangeRef.current?.(true)
  }, [seedFindFromSelection])

  const openReplace = useCallback((): void => {
    const seeded = seedFindFromSelection()
    setFindOpen(true)
    setReplaceOpen(true)
    setFindFocusTarget(seeded !== '' ? 'replace' : 'find')
    setFindFocusNonce(count => count + 1)
    onFindOpenChangeRef.current?.(true)
  }, [seedFindFromSelection])

  const closeFind = useCallback((): void => {
    setFindOpen(false)
    setReplaceOpen(false)
    onFindOpenChangeRef.current?.(false)
    localTextareaRef.current?.focus()
  }, [])

  useImperativeHandle(surfaceRef, () => ({
    openFind,
    openReplace,
    closeFind,
    revealLine,
  }), [openFind, openReplace, closeFind, revealLine])

  const stepMatch = useCallback((delta: 1 | -1): void => {
    if (matches.length === 0) return
    const nextIndex = (safeActiveMatchIndex + delta + matches.length) % matches.length
    setActiveMatchIndex(nextIndex)
    const match = matches[nextIndex]
    if (match !== undefined) revealMatch(match)
  }, [matches, revealMatch, safeActiveMatchIndex])

  const handleFindQueryChange = (event: ChangeEvent<HTMLInputElement>): void => {
    pendingRevealFirstMatchRef.current = true
    setFindQuery(event.target.value)
    setActiveMatchIndex(0)
  }

  const toggleCaseSensitive = (): void => {
    pendingRevealFirstMatchRef.current = true
    setCaseSensitive(prev => !prev)
    setActiveMatchIndex(0)
  }

  const handleReplaceOne = (): void => {
    const target = matches[safeActiveMatchIndex]
    if (target === undefined) return
    const edit = replaceMatchRange(value, target, replaceValue)
    const nextMatches = findAllMatches(edit.value, findQuery, caseSensitive)
    const afterOffset = edit.selectionEnd
    const nextIdx = nextMatches.findIndex(m => m.start >= afterOffset)
    const resolvedIndex = nextMatches.length === 0 ? 0 : (nextIdx >= 0 ? nextIdx : 0)
    const nextHighlight = nextMatches[resolvedIndex]
    pendingSelectionRef.current = {
      value: edit.value,
      start: nextHighlight?.start ?? edit.selectionStart,
      end: nextHighlight?.end ?? edit.selectionEnd,
      syncSelection: false,
    }
    setActiveMatchIndex(resolvedIndex)
    onChange(edit.value)
  }

  const handleReplaceAll = (): void => {
    if (findQuery === '' || matches.length === 0) return
    const edit = replaceAllMatches(value, findQuery, replaceValue, caseSensitive)
    if (edit.count === 0) return
    const caret = Math.min(localTextareaRef.current?.selectionStart ?? 0, edit.value.length)
    pendingSelectionRef.current = {
      value: edit.value,
      start: caret,
      end: caret,
      syncSelection: false,
    }
    setActiveMatchIndex(0)
    onChange(edit.value)
  }

  const handleReplaceInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (event.altKey || event.ctrlKey || event.metaKey) handleReplaceAll()
      else handleReplaceOne()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeFind()
    }
  }

  const handleFindInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      stepMatch(event.shiftKey ? -1 : 1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeFind()
    }
  }

  const handleSurfaceKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isFindShortcut(event)) {
      event.preventDefault()
      event.stopPropagation()
      openFind()
      return
    }
    if (isReplaceShortcut(event)) {
      event.preventDefault()
      event.stopPropagation()
      openReplace()
      return
    }
    if (findOpen && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      event.stopPropagation()
      closeFind()
    }
  }

  const handleTextareaChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    if (readOnly) return
    pendingSelectionRef.current = null
    const nextValue = event.target.value
    const caret = event.target.selectionStart
    applyActiveGutterLine(lineNumberAtOffset(nextValue, caret))
    onChange(nextValue)
  }

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    onKeyDown?.(event)
    if (event.defaultPrevented || event.nativeEvent.isComposing) return

    if (
      event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && !event.shiftKey
      && event.key.toLowerCase() === 'm'
    ) {
      event.preventDefault()
      const next = !tabMovesFocus
      setTabMovesFocus(next)
      setTabModeStatus(t(next ? 'editor.tabMovesFocusOn' : 'editor.tabMovesFocusOff'))
      return
    }

    if (
      !findOpen
      && event.key === 'Escape'
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && !event.shiftKey
    ) {
      event.preventDefault()
      if (!tabMovesFocus) {
        setTabMovesFocus(true)
        setTabModeStatus(t('editor.tabMovesFocusOn'))
      }
      return
    }

    const textarea = event.currentTarget
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (tabMovesFocus) return
      event.preventDefault()
      const edit = applyTabIndent(value, textarea.selectionStart, textarea.selectionEnd, event.shiftKey)
      if (!edit.changed) return
      pendingSelectionRef.current = {
        value: edit.value,
        start: edit.selectionStart,
        end: edit.selectionEnd,
        syncSelection: edit.selectionStart !== edit.selectionEnd,
      }
      onChange(edit.value)
      return
    }

    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const edit = applyEnterIndent(value, textarea.selectionStart, textarea.selectionEnd)
      if (edit === null) return
      event.preventDefault()
      pendingSelectionRef.current = {
        value: edit.value,
        start: edit.selectionStart,
        end: edit.selectionEnd,
        syncSelection: false,
      }
      onChange(edit.value)
    }
  }

  const handleTextareaBlur = (): void => {
    setTabMovesFocus(false)
  }

  const updateCaretLine = (textarea: HTMLTextAreaElement): void => {
    const caret = textarea.selectionStart
    applyActiveGutterLine(lineNumberAtOffset(textarea.value, caret))
  }

  const handleTextareaCaretEvent = (event: SyntheticEvent<HTMLTextAreaElement>): void => {
    updateCaretLine(event.currentTarget)
  }

  const handleTextareaSelect = (event: SyntheticEvent<HTMLTextAreaElement>): void => {
    updateCaretLine(event.currentTarget)
    onSelectRef.current?.(event)
  }

  const renderStart = isVirtualized
    ? Math.max(0, Math.min(visibleRange[0], Math.max(0, lines.length - 1)))
    : 0
  const renderEnd = isVirtualized
    ? (lines.length === 0 ? -1 : Math.max(renderStart, Math.min(visibleRange[1], lines.length - 1)))
    : lines.length - 1

  const indexForSpacers = lineHeightIndexRef.current
  const spacerReady = indexForSpacers.getCount() === lines.length
  const topSpacerHeight = isVirtualized && renderStart > 0
    ? (spacerReady ? indexForSpacers.getOffset(renderStart) : renderStart * DEFAULT_WRAP_LINE_HEIGHT_PX)
    : 0
  const bottomSpacerHeight = isVirtualized && renderEnd >= 0 && renderEnd < lines.length - 1
    ? (spacerReady
      ? Math.max(0, indexForSpacers.getTotalHeight() - indexForSpacers.getOffset(renderEnd + 1))
      : (lines.length - 1 - renderEnd) * DEFAULT_WRAP_LINE_HEIGHT_PX)
    : 0

  const gutterDigits = Math.max(2, String(lines.length).length)
  const gutterStyle = { '--code-gutter-digits': String(gutterDigits) } as CSSProperties
  const clampedActiveLine = Math.min(Math.max(1, activeLineRef.current), Math.max(1, lines.length))

  const renderedGutterLines = useMemo(() => {
    const items: ReactNode[] = []
    for (let idx = renderStart; idx <= renderEnd; idx += 1) {
      const lineNumber = idx + 1
      const isActive = lineNumber === clampedActiveLine
      const cachedHeight = wordWrap ? cachedWrapHeightsRef.current[idx] : undefined
      const rowStyle = cachedHeight !== undefined && cachedHeight > 0
        ? { height: `${cachedHeight}px` }
        : undefined
      items.push(
        <div
          key={lineNumber}
          ref={(el) => { gutterLineRefs.current[idx] = el }}
          className={clsx(css.gutterLine, isActive && css.gutterLineActive)}
          data-line-number={lineNumber}
          data-active={isActive ? 'true' : undefined}
          style={rowStyle}
        >
          {lineNumber}
        </div>,
      )
    }
    return items
  }, [renderStart, renderEnd, clampedActiveLine, wordWrap])

  const renderedHighlightLines = useMemo(() => {
    if (renderEnd < renderStart) return []
    const activeMatch = matches[safeActiveMatchIndex]
    const decoratedMatches: readonly TextMatchRange[] = matches.length <= MAX_RENDERED_FIND_MARKS
      ? matches
      : activeMatch === undefined
        ? []
        : [activeMatch]
    const decoratedActiveIndex = matches.length <= MAX_RENDERED_FIND_MARKS ? safeActiveMatchIndex : 0

    const firstOffset = lineStartOffsets[renderStart] ?? 0
    let matchCursor = findFirstMatchIndexAtOrAfter(decoratedMatches, firstOffset)
    const items: ReactNode[] = []

    for (let idx = renderStart; idx <= renderEnd; idx += 1) {
      const lineText = lines[idx] ?? ''
      const lineNumber = idx + 1
      const lineStartOffset = lineStartOffsets[idx] ?? 0
      const lineSpans = activeSpans?.[idx]
      const { segments, nextMatchCursor } = splitLineSpansWithMatches(
        lineText,
        lineStartOffset,
        lineSpans,
        decoratedMatches,
        matchCursor,
        decoratedActiveIndex,
      )
      matchCursor = nextMatchCursor

      items.push(
        <div
          key={lineNumber}
          ref={(el) => { highlightLineRefs.current[idx] = el }}
          className={css.highlightLine}
          data-code-line={lineNumber}
        >
          {segments.map((segment, segIndex) => {
            if (segment.matchIndex !== null) {
              return (
                <mark
                  key={segIndex}
                  className={clsx(css.findMatch, segment.active && css.findMatchActive)}
                  data-find-match=""
                  data-find-active={segment.active ? 'true' : undefined}
                  style={segment.style}
                >
                  {segment.text}
                </mark>
              )
            }
            if (segment.style !== undefined) {
              return <span key={segIndex} style={segment.style}>{segment.text}</span>
            }
            return segment.text
          })}
        </div>,
      )
    }
    return items
  }, [lines, lineStartOffsets, renderStart, renderEnd, activeSpans, matches, safeActiveMatchIndex])

  return (
    <div
      className={css.surface}
      data-code-editor=""
      data-highlight-tier={highlightTier}
      onKeyDown={handleSurfaceKeyDown}
    >
      {findOpen ? (
        <div
          className={css.findBar}
          data-file-find-bar=""
          role="search"
          aria-label={t('find.label')}
        >
          <div className={css.findRow}>
            <Tooltip label={t('find.toggleReplace')} side="bottom" delayMs={500}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={css.findButton}
                aria-label={t('find.toggleReplace')}
                aria-expanded={replaceOpen}
                onClick={() => { setReplaceOpen(open => !open) }}
              >
                {replaceOpen ? <IconChevronDownOutline14 /> : <IconChevronUpOutline14 />}
              </Button>
            </Tooltip>
            <Input
              ref={findInputRef}
              className={css.findInput}
              type="text"
              value={findQuery}
              placeholder={t('find.placeholder')}
              aria-label={t('find.placeholder')}
              onChange={handleFindQueryChange}
              onKeyDown={handleFindInputKeyDown}
            />
            <Tooltip label={t('find.matchCase')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={clsx(css.findFlag, caseSensitive && css.findFlagActive)}
                aria-label={t('find.matchCase')}
                aria-pressed={caseSensitive}
                onClick={toggleCaseSensitive}
              >
                Aa
              </button>
            </Tooltip>
            <span
              className={css.findCount}
              data-file-find-count=""
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {findQuery !== ''
                ? (matches.length > 0 ? `${safeActiveMatchIndex + 1}/${matches.length}` : t('find.noResults'))
                : ''}
            </span>
            <div className={css.findActions}>
              <Tooltip label={t('find.previous')} side="bottom" delayMs={500} disabled={matches.length === 0}>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className={css.findButton}
                  aria-label={t('find.previous')}
                  disabled={matches.length === 0}
                  onClick={() => { stepMatch(-1) }}
                >
                  <IconChevronUpOutline14 />
                </Button>
              </Tooltip>
              <Tooltip label={t('find.next')} side="bottom" delayMs={500} disabled={matches.length === 0}>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className={css.findButton}
                  aria-label={t('find.next')}
                  disabled={matches.length === 0}
                  onClick={() => { stepMatch(1) }}
                >
                  <IconChevronDownOutline14 />
                </Button>
              </Tooltip>
              <Tooltip label={t('find.close')} side="bottom" delayMs={500}>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className={css.findButton}
                  aria-label={t('find.close')}
                  onClick={closeFind}
                >
                  <IconCloseOutline16 size={14} />
                </Button>
              </Tooltip>
            </div>
          </div>
          {replaceOpen ? (
            <div className={css.findRow} data-file-replace-row="">
              <Input
                ref={replaceInputRef}
                className={css.findInput}
                type="text"
                value={replaceValue}
                placeholder={t('replace.placeholder')}
                aria-label={t('replace.placeholder')}
                onChange={(event) => { setReplaceValue(event.target.value) }}
                onKeyDown={handleReplaceInputKeyDown}
              />
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={css.replaceAction}
                disabled={matches.length === 0}
                onClick={handleReplaceOne}
              >
                {t('replace.one')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                type="button"
                className={css.replaceAction}
                disabled={matches.length === 0}
                onClick={handleReplaceAll}
              >
                {t('replace.all')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className={css.editorArea}>
        <div
          ref={gutterRef}
          className={css.gutter}
          data-code-gutter=""
          data-word-wrap={wordWrap ? 'true' : 'false'}
          aria-hidden="true"
          style={gutterStyle}
        >
          {isVirtualized ? (
            <div
              ref={gutterTopSpacerRef}
              className={css.virtualSpacer}
              style={{ height: `${topSpacerHeight}px` }}
            />
          ) : null}
          {renderedGutterLines}
          {isVirtualized ? (
            <div
              ref={gutterBottomSpacerRef}
              className={css.virtualSpacer}
              style={{ height: `${bottomSpacerHeight}px` }}
            />
          ) : null}
        </div>
        <div className={css.codeStage}>
          <pre
            ref={highlightRef}
            className={clsx(css.highlight, wordWrap && css.wrap)}
            aria-hidden="true"
            data-code-highlight=""
          >
            {isVirtualized ? (
              <div
                ref={highlightTopSpacerRef}
                className={css.virtualSpacer}
                style={{ height: `${topSpacerHeight}px` }}
              />
            ) : null}
            {renderedHighlightLines}
            {isVirtualized ? (
              <div
                ref={highlightBottomSpacerRef}
                className={css.virtualSpacer}
                style={{ height: `${bottomSpacerHeight}px` }}
              />
            ) : null}
          </pre>
          {wordWrap ? (
            <div
              ref={wrapMeasureRef}
              className={clsx(css.highlight, css.wrap, css.wrapMeasure)}
              aria-hidden="true"
            />
          ) : null}
          <textarea
            ref={attachTextarea}
            className={clsx(css.textarea, wordWrap && css.wrap)}
            value={value}
            readOnly={readOnly}
            aria-label={relativePath}
            aria-describedby={tabHintId}
            data-tab-moves-focus={tabMovesFocus ? 'true' : 'false'}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            onChange={handleTextareaChange}
            onKeyDown={handleTextareaKeyDown}
            onClick={handleTextareaCaretEvent}
            onKeyUp={handleTextareaCaretEvent}
            onSelect={handleTextareaSelect}
            onFocus={handleTextareaCaretEvent}
            onBlur={handleTextareaBlur}
            onScroll={syncScroll}
          />
          <span id={tabHintId} className={css.srOnly}>
            {t('editor.tabEscapeHint')}
          </span>
          <span
            className={css.srOnly}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-editor-tab-status=""
          >
            {tabModeStatus}
          </span>
        </div>
      </div>
    </div>
  )
}
