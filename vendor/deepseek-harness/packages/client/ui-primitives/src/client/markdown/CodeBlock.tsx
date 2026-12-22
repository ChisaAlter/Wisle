import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, Ref } from 'react'
import clsx from 'clsx'
import { writeClipboard } from '../clipboard.ts'
import { CodeToolbar, type CodeToolbarLabels } from '../CodeToolbar.tsx'
import {
  assembleDiffFenceTokens, isDiffContent, isDiffFenceLanguage, parseDiffFence, planDiffFenceJobs,
} from './diff-fence.ts'
import type { DiffRow } from './diff-fence.ts'
import { grammarForHint, type HighlightSpan } from './highlight-engine.ts'
import { dispatchHighlightJobs } from './highlight-jobs.ts'
import { useViewportHighlighting } from './useViewportHighlighting.ts'
import css from './CodeBlock.module.css'

export const CODE_HIGHLIGHT_MAX_CHARS = 128 * 1024
export const CODE_HIGHLIGHT_MAX_LINES = 3000
export const CODE_HIGHLIGHT_MAX_LINE_CHARS = 4096
export const MAX_CODE_CACHE_ENTRIES = 512
export const MAX_CODE_CACHE_BYTES = 8 * 1024 * 1024
const MAX_CODE_CACHE_ENTRY_BYTES = 2 * 1024 * 1024

type CachedCodeHighlight =
  | { kind: 'lines'; lines: readonly (readonly HighlightSpan[])[]; bytes: number }
  | { kind: 'diff'; tokens: ReadonlyMap<number, readonly HighlightSpan[]>; bytes: number }

const codeHighlightCache = new Map<string, CachedCodeHighlight>()
let codeHighlightCacheBytes = 0

/** Reset the module-level Worker highlight LRU cache (used by unit tests). */
export function clearCodeHighlightCacheForTests(): void {
  codeHighlightCache.clear()
  codeHighlightCacheBytes = 0
}

/** Dual 32-bit FNV/Murmur-mixed content hash + exact UTF-16 length (decoupled from global grammar counters). */
function hashCodeContent(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193)
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${text.length.toString(36)}`
}

function estimateLinesBytes(lines: readonly (readonly HighlightSpan[])[]): number {
  let bytes = 64
  for (const line of lines) {
    bytes += 32
    for (const span of line) {
      bytes += span.text.length * 2 + 48
    }
  }
  return bytes
}

function estimateDiffTokensBytes(tokens: ReadonlyMap<number, readonly HighlightSpan[]>): number {
  let bytes = 64
  for (const line of tokens.values()) {
    bytes += 40
    for (const span of line) {
      bytes += span.text.length * 2 + 48
    }
  }
  return bytes
}

function touchCodeCache(key: string): CachedCodeHighlight | undefined {
  const entry = codeHighlightCache.get(key)
  if (entry === undefined) return undefined
  codeHighlightCache.delete(key)
  codeHighlightCache.set(key, entry)
  return entry
}

function storeCodeCache(
  key: string,
  entry:
    | { kind: 'lines'; lines: readonly (readonly HighlightSpan[])[] }
    | { kind: 'diff'; tokens: ReadonlyMap<number, readonly HighlightSpan[]> },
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
   * The code is still growing (a streaming markdown fence). Highlighting runs
   * off the main thread in the shared Worker; completed lines preserve DOM
   * stability while appended text renders immediately as plain text until the
   * Worker reply lands.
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
 * The `pre` attributes matching shiki's css-variables theme so Worker-tokenized
 * trees preserve full visual parity with shiki themes.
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

function renderPlainLine(line: string, index: number): ReactNode {
  return (
    <Fragment key={index}>
      {index > 0 && '\n'}
      <span className="line">{line}</span>
    </Fragment>
  )
}

function renderGroupedHighlightLines(
  highlightedLines: readonly (readonly HighlightSpan[])[],
  plainTailLines?: readonly string[],
): ReactNode {
  const groups: ReactNode[] = []
  let pending: ReactNode[] = []
  let lineIndex = 0

  for (const line of highlightedLines) {
    pending.push(renderLine(line, lineIndex))
    lineIndex += 1
    if (pending.length === STREAMING_LINE_GROUP_SIZE) {
      const start = lineIndex - pending.length
      groups.push(<Fragment key={start}>{pending}</Fragment>)
      pending = []
    }
  }

  if (plainTailLines !== undefined) {
    for (const raw of plainTailLines) {
      pending.push(renderPlainLine(raw, lineIndex))
      lineIndex += 1
      if (pending.length === STREAMING_LINE_GROUP_SIZE) {
        const start = lineIndex - pending.length
        groups.push(<Fragment key={start}>{pending}</Fragment>)
        pending = []
      }
    }
  }

  if (pending.length > 0) {
    const start = lineIndex - pending.length
    groups.push(<Fragment key={start}>{pending}</Fragment>)
  }

  return <pre {...SHIKI_PRE_PROPS}><code>{groups}</code></pre>
}

interface WorkerCodeState {
  readonly key: string
  readonly lang: string
  readonly code: string
  readonly lines: readonly (readonly HighlightSpan[])[]
}

interface WorkerDiffState {
  readonly key: string
  readonly tokens: ReadonlyMap<number, readonly HighlightSpan[]>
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
  const diffRows = useMemo(() => ((diff ?? isDiffFenceLanguage(lang)) ? parseDiffFence(trimmed) : undefined),
    [trimmed, lang, diff])
  const sourceLines = lineNumbers ? trimmed.split('\n') : undefined
  const rootRef = useRef<HTMLDivElement>(null)
  // Diff rows join the same viewport gate as grammar-highlighted fences, so an
  // off-screen fence paints its row colors without dispatching Worker jobs.
  const highlighting = useViewportHighlighting(rootRef, diffRows === undefined ? lang : 'diff')
  const resolvedLang = useMemo(() => (diffRows === undefined ? grammarForHint(lang) : undefined), [diffRows, lang])
  const contentHash = useMemo(() => hashCodeContent(trimmed), [trimmed])
  const cacheKey = diffRows !== undefined
    ? `diff\0${contentHash}`
    : `${resolvedLang ?? ''}\0${contentHash}`

  const [workerCode, setWorkerCode] = useState<WorkerCodeState | null>(null)
  const [workerDiff, setWorkerDiff] = useState<WorkerDiffState | null>(null)

  const cachedEntry = useMemo(() => {
    if (!highlighting || !withinHighlightLimits) return undefined
    if (diffRows === undefined && resolvedLang === undefined) return undefined
    return touchCodeCache(cacheKey)
  }, [highlighting, withinHighlightLimits, diffRows, resolvedLang, cacheKey])

  // Dispatch Diff Fence tokenization strictly off-thread via the shared highlight Worker.
  useEffect(() => {
    if (diffRows === undefined || !highlighting || !withinHighlightLimits) return
    if (cachedEntry?.kind === 'diff') return
    if (workerDiff?.key === cacheKey) return

    const plans = planDiffFenceJobs(diffRows)
    if (plans.length === 0) return

    let cancelled = false
    const results: Array<readonly HighlightSpan[][] | undefined> = new Array(plans.length)
    let completed = 0
    const run = dispatchHighlightJobs(
      plans.map(plan => ({ code: plan.code, lang: plan.lang, preserveTrailingEmptyLine: true })),
      {
        cancelled: () => cancelled,
        apply: (job, spans) => {
          if (cancelled) return
          results[job] = spans
          completed += 1
          if (completed < plans.length) return
          const assembled = assembleDiffFenceTokens(plans, results)
          if (assembled === undefined) return
          storeCodeCache(cacheKey, { kind: 'diff', tokens: assembled }, estimateDiffTokensBytes(assembled))
          setWorkerDiff({ key: cacheKey, tokens: assembled })
        },
        failed: () => {
          // Graceful plain-text degradation: never fall back to main-thread Shiki.
        },
      },
    )
    if (run === undefined) return
    return () => {
      cancelled = true
      run.cancel()
    }
  }, [diffRows, highlighting, withinHighlightLimits, cachedEntry, workerDiff, cacheKey])

  // Dispatch standard & streaming CodeBlock tokenization strictly off-thread via the shared Worker.
  useEffect(() => {
    if (diffRows !== undefined || !highlighting || !withinHighlightLimits || resolvedLang === undefined) return
    if (cachedEntry?.kind === 'lines') return
    if (workerCode?.key === cacheKey) {
      if (streaming !== true) {
        storeCodeCache(cacheKey, { kind: 'lines', lines: workerCode.lines }, estimateLinesBytes(workerCode.lines))
      }
      return
    }

    let cancelled = false
    const run = dispatchHighlightJobs(
      [{ code: trimmed, lang: resolvedLang, preserveTrailingEmptyLine: true }],
      {
        cancelled: () => cancelled,
        apply: (_job, spans) => {
          if (cancelled || spans === undefined) return
          if (streaming !== true) {
            storeCodeCache(cacheKey, { kind: 'lines', lines: spans }, estimateLinesBytes(spans))
          }
          setWorkerCode({ key: cacheKey, lang: resolvedLang, code: trimmed, lines: spans })
        },
        failed: () => {
          // Graceful plain-text degradation: never fall back to main-thread Shiki.
        },
      },
    )
    if (run === undefined) return
    return () => {
      cancelled = true
      run.cancel()
    }
  }, [diffRows, highlighting, withinHighlightLimits, resolvedLang, cachedEntry, workerCode, cacheKey, trimmed, streaming])

  const diffTokens = useMemo(() => {
    if (diffRows === undefined || !highlighting || !withinHighlightLimits) return undefined
    if (cachedEntry?.kind === 'diff') return cachedEntry.tokens
    if (workerDiff?.key === cacheKey) return workerDiff.tokens
    return undefined
  }, [diffRows, highlighting, withinHighlightLimits, cachedEntry, workerDiff, cacheKey])

  const highlightedBody = useMemo<ReactNode | undefined>(() => {
    if (diffRows !== undefined || !highlighting || !withinHighlightLimits || resolvedLang === undefined) {
      return undefined
    }
    const exactLines = cachedEntry?.kind === 'lines'
      ? cachedEntry.lines
      : (workerCode?.key === cacheKey ? workerCode.lines : undefined)
    if (exactLines !== undefined) {
      return renderGroupedHighlightLines(exactLines)
    }
    // While a streaming fence grows and awaits the latest Worker reply, keep
    // already-highlighted completed prefix lines mounted and append the new tail as plain text
    // inside the same `<pre class="shiki">` tree so completed lines never remount.
    if (
      streaming === true
      && workerCode !== null
      && workerCode.lang === resolvedLang
      && trimmed.startsWith(workerCode.code)
      && workerCode.lines.length > 0
    ) {
      if (trimmed.charCodeAt(workerCode.code.length) === 10) {
        const tailPlainLines = trimmed.slice(workerCode.code.length + 1).split('\n')
        return renderGroupedHighlightLines(workerCode.lines, tailPlainLines)
      }
      const completedPrefixEnd = workerCode.code.lastIndexOf('\n')
      const completedCount = completedPrefixEnd >= 0
        ? workerCode.code.slice(0, completedPrefixEnd).split('\n').length
        : 0
      const prefixLines = completedCount > 0 ? workerCode.lines.slice(0, completedCount) : []
      const tailText = completedPrefixEnd >= 0 ? trimmed.slice(completedPrefixEnd + 1) : trimmed
      const tailPlainLines = tailText.split('\n')
      return renderGroupedHighlightLines(prefixLines, tailPlainLines)
    }
    return undefined
  }, [diffRows, highlighting, withinHighlightLimits, resolvedLang, cachedEntry, workerCode, cacheKey, streaming, trimmed])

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

  const body = diffRows !== undefined
    ? (
      <pre className={css.plain}><code>{diffRows.rows.map((row, index) => renderDiffRow(row, index, diffTokens?.get(index)))}</code></pre>
    )
    : highlightedBody !== undefined
      ? highlightedBody
      : (
        <pre className={css.plain}><code>{sourceLines === undefined ? trimmed : sourceLines.map((line, index) => (
          <Fragment key={index}>{index > 0 && '\n'}<span className="line">{line}</span></Fragment>
        ))}</code></pre>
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
