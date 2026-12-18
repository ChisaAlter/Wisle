import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactNode, Ref } from 'react'
import clsx from 'clsx'
import { writeClipboard } from '../clipboard.ts'
import { CodeToolbar, type CodeToolbarLabels } from '../CodeToolbar.tsx'
import {
  diffFenceTokens, isDiffContent, isDiffFenceLanguage, parseDiffFence,
} from './diff-fence.ts'
import type { DiffRow } from './diff-fence.ts'
import {
  StreamingHighlightSession, grammarLoadCount, highlightToHtml, subscribeGrammarLoaded, supportsHighlighting,
} from './highlight.ts'
import type { HighlightSpan, StreamingHighlightFrame } from './highlight.ts'
import { useViewportHighlighting } from './useViewportHighlighting.ts'
import css from './CodeBlock.module.css'

export const CODE_HIGHLIGHT_MAX_CHARS = 128 * 1024
export const CODE_HIGHLIGHT_MAX_LINES = 3000
export const CODE_HIGHLIGHT_MAX_LINE_CHARS = 4096
export const CODE_ASYNC_HIGHLIGHT_CHARS = 16 * 1024
export const CODE_ASYNC_HIGHLIGHT_LINES = 250
export const MAX_CODE_CACHE_ENTRIES = 64
export const MAX_CODE_CACHE_BYTES = 2 * 1024 * 1024
const MAX_CODE_CACHE_ENTRY_BYTES = 512 * 1024
const ASYNC_HIGHLIGHT_SLICE_MS = 12
const ASYNC_HIGHLIGHT_STEP_LINES = 80

type CachedCodeHighlight =
  | { kind: 'html'; html: string; bytes: number }
  | { kind: 'node'; node: ReactNode; bytes: number }

const codeHighlightCache = new Map<string, CachedCodeHighlight>()
let codeHighlightCacheBytes = 0

function touchCodeCache(key: string): CachedCodeHighlight | undefined {
  const entry = codeHighlightCache.get(key)
  if (entry === undefined) return undefined
  codeHighlightCache.delete(key)
  codeHighlightCache.set(key, entry)
  return entry
}

function storeCodeCache(
  key: string,
  entry: { kind: 'html'; html: string } | { kind: 'node'; node: ReactNode },
  estimatedBytes: number,
): void {
  const bytes = Math.max(64, estimatedBytes)
  if (bytes > MAX_CODE_CACHE_ENTRY_BYTES) return
  const existing = codeHighlightCache.get(key)
  if (existing !== undefined) {
    codeHighlightCache.delete(key)
    codeHighlightCacheBytes -= existing.bytes
  }
  while (
    codeHighlightCache.size > 0
    && (codeHighlightCache.size >= MAX_CODE_CACHE_ENTRIES || codeHighlightCacheBytes + bytes > MAX_CODE_CACHE_BYTES)
  ) {
    const oldest = codeHighlightCache.entries().next().value
    if (oldest === undefined) break
    const [oldestKey, oldestEntry] = oldest
    codeHighlightCache.delete(oldestKey)
    codeHighlightCacheBytes -= oldestEntry.bytes
  }
  codeHighlightCache.set(key, { ...entry, bytes })
  codeHighlightCacheBytes += bytes
}

interface CodeBlockMetrics {
  chars: number
  lines: number
  exceedsMaxLine: boolean
}

function measureCodeBlock(text: string): CodeBlockMetrics {
  const chars = text.length
  if (chars > CODE_HIGHLIGHT_MAX_CHARS) {
    return { chars, lines: 0, exceedsMaxLine: false }
  }
  let lines = 1
  let lineStart = 0
  let exceedsMaxLine = false
  while (true) {
    const nextBreak = text.indexOf('\n', lineStart)
    const lineLength = (nextBreak === -1 ? chars : nextBreak) - lineStart
    if (lineLength > CODE_HIGHLIGHT_MAX_LINE_CHARS) {
      exceedsMaxLine = true
      break
    }
    if (nextBreak === -1) break
    lines += 1
    if (lines > CODE_HIGHLIGHT_MAX_LINES) break
    lineStart = nextBreak + 1
  }
  return { chars, lines, exceedsMaxLine }
}

function advanceLineOffset(text: string, fromOffset: number, lineCount: number): number {
  let offset = fromOffset
  for (let i = 0; i < lineCount && offset < text.length; i++) {
    const nextBreak = text.indexOf('\n', offset)
    if (nextBreak === -1) return text.length
    offset = nextBreak + 1
  }
  return offset
}

export interface CodeBlockProps {
  /** The source text, rendered verbatim (trailing newline trimmed for display). */
  code: string
  /** Grammar hint (markdown fence info string or a fixed caller id); unknown = plain. */
  lang?: string | undefined
  /**
   * Render unified-diff rows: row colors by marker column, and each file's
   * removed and added sides tokenized with the language its header names.
   * Omitted, a `diff` or `patch` `lang` selects them; `true` or `false` forces
   * the choice for any `lang`.
   */
  diff?: boolean | undefined
  /**
   * The code is still growing (a streaming markdown fence): highlight through
   * a per-instance {@link StreamingHighlightSession}, which re-tokenizes only
   * appended text and keeps completed line groups (and DOM) untouched. The
   * caller must keep the component instance stable across growth (a
   * stream-stable React key); an unchanged streamed fence also retains that
   * tree when it settles. Cold settled callers get shiki's HTML.
   */
  streaming?: boolean | undefined
  /** Extra class merged onto the wrapper (callers position; this component draws). */
  className?: string | undefined
  /** Ref for the stable source-content wrapper, for owners that use it as a scrollport. */
  contentRef?: Ref<HTMLDivElement> | undefined
  /** Show a numbered gutter without adding numbers to copied source. Defaults to false. */
  lineNumbers?: boolean | undefined
  /** Show the language and copy header; false when the caller supplies a toolbar. Defaults to true. */
  showHeader?: boolean | undefined
  /** Copy-button idle label; the owner passes localized copy (this package is cordis-free, so copy arrives via props). */
  copyLabel: string
  /** Copy-button label during the post-copy confirmation window. */
  copiedLabel: string
  /** Enable the shared card toolbar and spacing; omit for custom toolbar layouts. */
  toolbarLabels?: CodeToolbarLabels | undefined
  /** With toolbarLabels, use the owner's wrapping preference and omit the toolbar's local wrap action. */
  wrap?: boolean | undefined
}

/**
 * The `pre` attributes shiki's HTML arm emits for the css-variables theme,
 * mirrored so the streaming arm's tree is interchangeable with the settled
 * swap (`tests/streaming-code-block.client.spec.tsx` pins the two arms'
 * parity).
 */
const SHIKI_PRE_PROPS = {
  className: 'shiki css-variables',
  style: { backgroundColor: 'var(--shiki-background)', color: 'var(--shiki-foreground)' },
  tabIndex: 0,
} as const

/** Completed-line group size; React reconciles groups while the DOM remains line-for-line identical. */
const STREAMING_LINE_GROUP_SIZE = 32

/** Line class per row kind; context rows keep the block's default ink. */
const DIFF_ROW_CLASS: Record<DiffRow['kind'], string | undefined> = {
  add: css.diffAdd,
  del: css.diffDel,
  hunk: css.diffHunk,
  meta: css.diffMeta,
  context: css.diffContext,
}

/** One diff row: optional marker column, then the body with its token colors. */
function renderDiffRow(row: DiffRow, index: number, tokens: readonly HighlightSpan[] | undefined): ReactNode {
  const kindClass = DIFF_ROW_CLASS[row.kind]
  return (
    <Fragment key={index}>
      {index > 0 && '\n'}
      <span className={clsx('line', css.diffLine, kindClass)}>
        {isDiffContent(row)
          ? <Fragment>
            <span className={css.diffMarker}>{row.marker}</span>
            {tokens === undefined
              ? row.body
              : tokens.map((span, spanIndex) => <span key={spanIndex} style={span.style}>{span.text}</span>)}
          </Fragment>
          : row.raw}
      </span>
    </Fragment>
  )
}

function renderLine(line: readonly HighlightSpan[], index: number): ReactNode {
  return (
    <Fragment key={index}>
      {index > 0 && '\n'}
      <span className="line">
        {line.map((span, spanIndex) => <span key={spanIndex} style={span.style}>{span.text}</span>)}
      </span>
    </Fragment>
  )
}

interface HighlightLineTree {
  code: string
  lang: string | undefined
  generation: number
  frame: StreamingHighlightFrame
  groups: ReactNode[]
  pending: ReactNode[]
  nextLine: number
  body: ReactNode
}

function buildHighlightTree(
  previous: HighlightLineTree | null,
  frame: StreamingHighlightFrame,
  code: string,
  lang: string | undefined,
): HighlightLineTree {
  if (previous?.frame === frame && previous.code === code && previous.lang === lang) {
    return previous
  }
  const sameGeneration = previous?.generation === frame.generation
  const groups = sameGeneration ? [...previous.groups] : []
  let pending = sameGeneration ? [...previous.pending] : []
  let nextLine = sameGeneration ? previous.nextLine : 0
  for (const line of frame.appended) {
    pending.push(renderLine(line, nextLine))
    nextLine += 1
    if (pending.length !== STREAMING_LINE_GROUP_SIZE) continue
    const start = nextLine - pending.length
    groups.push(<Fragment key={start}>{pending}</Fragment>)
    pending = []
  }
  const tail = frame.tail.map((line, index) => renderLine(line, nextLine + index))
  const tailGroup = <Fragment key={nextLine - pending.length}>{[...pending, ...tail]}</Fragment>
  const body = <pre {...SHIKI_PRE_PROPS}><code>{groups}{tailGroup}</code></pre>
  return { code, lang, generation: frame.generation, frame, groups, pending, nextLine, body }
}

/** Header banner for a block that has no owner toolbar: the language label and the copy action. */
function CodeBanner({ lang, copied, copyLabel, copiedLabel, onCopy }: {
  readonly lang: string | undefined
  readonly copied: boolean
  readonly copyLabel: string
  readonly copiedLabel: string
  readonly onCopy: () => void
}) {
  return (
    <div className={css.banner} data-code-block-banner>
      <div className={css.infostring} data-text-interaction-exclude="">{lang ?? ''}</div>
      <div className={css.action}>
        <button type="button" className={css.copyButton} onClick={onCopy}>
          {copied ? copiedLabel : copyLabel}
        </button>
      </div>
    </div>
  )
}

export function CodeBlock({
  code, lang, diff, streaming, className, contentRef, lineNumbers = false, showHeader = true, copyLabel, copiedLabel, toolbarLabels, wrap,
}: CodeBlockProps) {
  const trimmed = code.endsWith('\n') ? code.slice(0, -1) : code
  const metrics = useMemo(() => measureCodeBlock(trimmed), [trimmed])
  const withinHighlightLimits = metrics.chars <= CODE_HIGHLIGHT_MAX_CHARS
    && metrics.lines <= CODE_HIGHLIGHT_MAX_LINES
    && !metrics.exceedsMaxLine
  const preferAsyncHighlight = withinHighlightLimits
    && (metrics.chars > CODE_ASYNC_HIGHLIGHT_CHARS || metrics.lines > CODE_ASYNC_HIGHLIGHT_LINES)
  const diffRows = useMemo(() => ((diff ?? isDiffFenceLanguage(lang)) ? parseDiffFence(trimmed) : undefined),
    [trimmed, lang, diff])
  const sourceLines = lineNumbers ? trimmed.split('\n') : undefined
  const rootRef = useRef<HTMLDivElement>(null)
  // Diff rows join the same viewport gate as grammar-highlighted fences, so an
  // off-screen fence paints its row colors without tokenizing the body.
  const highlighting = useViewportHighlighting(rootRef, diffRows === undefined ? lang : 'diff')
  // Re-render when a lazy grammar finishes loading, so a fence that showed plain
  // text while its language's grammar imported picks up highlighting. The
  // snapshot value is opaque; only its change across renders drives the memo.
  const loaded = useSyncExternalStore(subscribeGrammarLoaded, grammarLoadCount, grammarLoadCount)
  const [asyncDiffTokens, setAsyncDiffTokens] = useState<{
    code: string
    loaded: number
    tokens: ReturnType<typeof diffFenceTokens> | undefined
  } | null>(null)
  useEffect(() => {
    if (diffRows === undefined || !highlighting || !withinHighlightLimits || !preferAsyncHighlight) {
      setAsyncDiffTokens(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      setAsyncDiffTokens({ code: trimmed, loaded, tokens: diffFenceTokens(diffRows) })
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [diffRows, highlighting, withinHighlightLimits, preferAsyncHighlight, trimmed, loaded])
  const diffTokens = useMemo(
    () => {
      if (diffRows === undefined || !highlighting || !withinHighlightLimits) return undefined
      if (preferAsyncHighlight) {
        return asyncDiffTokens?.code === trimmed && asyncDiffTokens.loaded === loaded
          ? asyncDiffTokens.tokens
          : undefined
      }
      return diffFenceTokens(diffRows)
    },
    [diffRows, highlighting, withinHighlightLimits, preferAsyncHighlight, asyncDiffTokens, trimmed, loaded],
  )
  // Streaming state lives in refs mutated inside the memo (the MarkdownText
  // streaming-cache pattern): the session's caches carry across chunks only
  // because the owner keys this instance stably while the fence grows.
  const sessionRef = useRef<StreamingHighlightSession | null>(null)
  const lineCacheRef = useRef<HighlightLineTree | null>(null)
  const settledRef = useRef(false)
  const streamedBody = useMemo(() => {
    // A diff fence draws its own rows; the session's single-language stream is unused.
    if (!highlighting || diffRows !== undefined || !withinHighlightLimits) {
      sessionRef.current = null
      lineCacheRef.current = null
      settledRef.current = false
      return undefined
    }
    if (streaming !== true) {
      const previous = lineCacheRef.current
      if (previous !== null && previous.code === trimmed && previous.lang === lang) {
        settledRef.current = true
        return previous.body
      }
      sessionRef.current = null
      lineCacheRef.current = null
      settledRef.current = true
      return undefined
    }
    if (settledRef.current) {
      sessionRef.current = null
      lineCacheRef.current = null
      settledRef.current = false
    }
    sessionRef.current ??= new StreamingHighlightSession()
    const frame = sessionRef.current.updateFrame(trimmed, lang)
    if (frame === undefined) {
      lineCacheRef.current = null
      return undefined
    }
    const nextTree = buildHighlightTree(lineCacheRef.current, frame, trimmed, lang)
    lineCacheRef.current = nextTree
    return nextTree.body
  }, [streaming, highlighting, diffRows, withinHighlightLimits, trimmed, lang, loaded])
  const cacheKey = `${loaded}:${lang ?? ''}\0${trimmed}`
  const [asyncBody, setAsyncBody] = useState<{ key: string; node: ReactNode } | null>(null)
  const cachedSettled = useMemo(() => {
    if (diffRows !== undefined || !highlighting || streaming === true || streamedBody !== undefined || !withinHighlightLimits) {
      return undefined
    }
    const cached = touchCodeCache(cacheKey)
    if (cached !== undefined) return cached
    if (preferAsyncHighlight) return undefined
    const computed = highlightToHtml(trimmed, lang)
    if (computed === undefined) return undefined
    storeCodeCache(cacheKey, { kind: 'html', html: computed }, (cacheKey.length + computed.length) * 2)
    return { kind: 'html' as const, html: computed }
  }, [diffRows, highlighting, streaming, streamedBody, withinHighlightLimits, preferAsyncHighlight, cacheKey, trimmed, lang])

  useEffect(() => {
    if (
      diffRows !== undefined
      || !highlighting
      || streaming === true
      || streamedBody !== undefined
      || !withinHighlightLimits
      || !preferAsyncHighlight
      || cachedSettled !== undefined
      || !supportsHighlighting(lang)
    ) {
      return
    }
    let cancelled = false
    let timer = 0
    const session = new StreamingHighlightSession()
    let tree: HighlightLineTree | null = null
    let cursor = 0

    const step = (): void => {
      timer = 0
      if (cancelled) return
      const sliceStart = performance.now()
      while (!cancelled && cursor < trimmed.length) {
        cursor = advanceLineOffset(trimmed, cursor, ASYNC_HIGHLIGHT_STEP_LINES)
        const slice = cursor >= trimmed.length ? trimmed : trimmed.slice(0, cursor)
        const frame = session.updateFrame(slice, lang)
        if (frame === undefined) return
        tree = buildHighlightTree(tree, frame, slice, lang)
        if (cursor >= trimmed.length) {
          storeCodeCache(cacheKey, { kind: 'node', node: tree.body }, (cacheKey.length + trimmed.length * 2) * 2)
          setAsyncBody({ key: cacheKey, node: tree.body })
          return
        }
        if (performance.now() - sliceStart >= ASYNC_HIGHLIGHT_SLICE_MS) break
      }
      if (!cancelled && cursor < trimmed.length) {
        timer = window.setTimeout(step, 0)
      }
    }

    timer = window.setTimeout(step, 0)
    return () => {
      cancelled = true
      if (timer !== 0) window.clearTimeout(timer)
    }
  }, [diffRows, highlighting, streaming, streamedBody, withinHighlightLimits, preferAsyncHighlight, cachedSettled, cacheKey, trimmed, lang])

  const html = cachedSettled?.kind === 'html' ? cachedSettled.html : undefined
  const asyncNode = cachedSettled?.kind === 'node'
    ? cachedSettled.node
    : (asyncBody?.key === cacheKey ? asyncBody.node : undefined)
  const [copied, setCopied] = useState(false)
  const [localWrapped, setWrapped] = useState(true)
  const wrapped = wrap ?? localWrapped
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<number | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const onCopy = useCallback(() => {
    if (copied) return
    /* v8 ignore next -- both arms always mount a <pre>; trimmed is the
       typed fallback if the DOM shape ever diverges. */
    const text = rootRef.current?.querySelector('pre')?.textContent ?? trimmed
    void writeClipboard(text).then((ok) => {
      if (!ok || !mountedRef.current) return
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        if (mountedRef.current) setCopied(false)
      }, 1000)
    })
  }, [copied, trimmed])
  const toggleWrapped = useCallback((): void => { setWrapped(value => !value) }, [])
  // An owner-supplied `wrap` hides the toggle, so the toolbar only offers it when this block owns the state.
  const wrapToggle = wrap === undefined ? toggleWrapped : undefined

  // shiki's HTML output is a static span tree it generated from `code` (no
  // user HTML passes through), the sanctioned innerHTML consumption path per
  // shiki's own docs.
  const body = diffRows !== undefined
    ? (
      <pre className={css.plain}><code>{diffRows.rows.map((row, index) => renderDiffRow(row, index, diffTokens?.get(index)))}</code></pre>
    )
    : streamedBody !== undefined
      ? streamedBody
      : asyncNode !== undefined
        ? asyncNode
        : html === undefined
          ? (
            <pre className={css.plain}><code>{sourceLines === undefined ? trimmed : sourceLines.map((line, index) => (
              <Fragment key={index}>{index > 0 && '\n'}<span className="line">{line}</span></Fragment>
            ))}</code></pre>
          )
          : (
            <div dangerouslySetInnerHTML={{ __html: html }} />
          )

  return (
    <div ref={rootRef} className={clsx(css.block, 'md-code-block', lineNumbers && css.numbered, diffRows !== undefined && !lineNumbers && css.diffFence, toolbarLabels !== undefined && css.card, className)}
      data-line-numbers={lineNumbers || undefined}
      data-code-wrap={toolbarLabels === undefined ? undefined : wrapped}
      style={sourceLines === undefined ? undefined : {
        '--dsl-code-block-line-number-width': `${Math.max(2, String(sourceLines.length).length)}ch`,
      } as CSSProperties}>
      {/* These paired attributes are stable semantic hooks for owner styling and DOM tests. */}
      {showHeader && <div className={css.bannerWrap}>
        {toolbarLabels !== undefined ? <CodeToolbar
          lang={lang} labels={toolbarLabels} copyLabel={copyLabel} copiedLabel={copiedLabel}
          copied={copied} wrapped={wrapped} onCopy={onCopy}
          onWrap={wrapToggle}
        /> : <CodeBanner lang={lang} copied={copied} copyLabel={copyLabel} copiedLabel={copiedLabel} onCopy={onCopy} />}
      </div>}
      <div ref={contentRef} className={css.content} data-code-block-content>{body}</div>
    </div>
  )
}
