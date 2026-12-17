import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCheckCircleOutlineRegular,
  IconCloseCircleFillRegular,
  IconCloseOutlineRegular,
  IconInfoOutline16,
  IconWarningTriangleOutlineRegular,
} from './icons/index.tsx'
import { acquireToastStack, registerToastLayer } from './useModalLayer.ts'
import css from './Toast.module.css'

/** Full-opacity hold before the fade starts, when the owner names none. */
const HOLD_MS = 3000
/** Fade duration. Must agree with the stylesheet's toast-fade duration. */
const FADE_MS = 1000
/** Hold for a notice that carries a recovery action, long enough to reach it. */
const ACTION_HOLD_MS = 6000
/** Default hold for error notices so failure copy stays readable. */
const ERROR_HOLD_MS = 8000
/** Length threshold beyond which a notice offers copy and expandable full text. */
const LONG_TOAST_CHARS = 180
/** Heuristic matching stack traces and structured multi-line diagnostics. */
const DIAGNOSTIC_TEXT_RE = /\n\s*at\s+|\bERR_[A-Z0-9_]+\b|\bstartup failed:|Failed plugins\s*\(|\n\s*(?:Package:|Caused by:)/i

function isChineseLocale(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') {
    return injected.toLowerCase().startsWith('zh')
  }
  if (typeof document !== 'undefined' && document.documentElement.lang.trim() !== '') {
    return document.documentElement.lang.toLowerCase().startsWith('zh')
  }
  if (typeof navigator === 'object' && navigator.language.trim() !== '') {
    return navigator.language.toLowerCase().startsWith('zh')
  }
  return true
}

function partitionToastCopy(text: string, explicitDetail: string | undefined): { summary: string; detail: string | undefined } {
  const trimmedDetail = explicitDetail?.trim()
  if (trimmedDetail !== undefined && trimmedDetail !== '' && trimmedDetail !== text.trim()) {
    return { summary: text, detail: trimmedDetail }
  }
  const trimmed = text.trim()
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  const isDiagnostic = lines.length >= 2 && (DIAGNOSTIC_TEXT_RE.test(trimmed) || lines.length >= 3 || trimmed.length > LONG_TOAST_CHARS)
  if (isDiagnostic) {
    const first = lines[0] ?? trimmed
    const summary = first.length > LONG_TOAST_CHARS ? `${first.slice(0, LONG_TOAST_CHARS - 1).trimEnd()}…` : first
    return { summary, detail: trimmed }
  }
  if (trimmed.length > LONG_TOAST_CHARS) {
    return { summary: text, detail: trimmed }
  }
  return { summary: text, detail: undefined }
}

/**
 * Transient bottom-right banner: slides in, holds at full opacity, fades out,
 * then reports done so the owner can unmount it. Re-showing the same text
 * restarts the cycle when the owner remounts the component (key it by a
 * per-show sequence). Rendered through a body portal so an owner inside a
 * transformed or filtered ancestor cannot trap the fixed banner in that
 * ancestor's box.
 * With unchanged holdMs, parent rerenders do not extend the lifetime.
 * Completion calls the latest onDone handler; fully faded actions receive no input.
 *
 * The hold is the owner's to set, because how long a banner has to stay
 * depends on how much there is to read: a one-line limit lands in the default
 * window, while a failure that names what broke does not. One value drives
 * both the unmount timer and the stylesheet's fade delay — the stylesheet
 * reads it as a custom property — so the two can no longer disagree and leave
 * the banner unmounting mid-fade.
 * @param props.text - resolved banner copy; the owner passes localized text.
 * @param props.icon - optional leading glyph (e.g. a warning icon); ignored
 * when `tone` supplies its own semantic glyph.
 * @param props.tone - 'success' renders a circled green check, 'error' and
 * 'warning' render a semantic warning glyph with matching surface tinting;
 * omitted, an explicit icon keeps the default tint without a badge wash.
 * @param props.actions - optional inline actions continuing the sentence:
 * each renders its plain-text `prefix` (a connective like 或) followed by its
 * localized `label` as blue clickable text, flowing after `text` as one
 * sentence. Each press is the owner's to handle (e.g. undo the reported
 * change, then unmount the toast). The banner surface stays click-through —
 * only the action text takes the pointer.
 * @param props.holdMs - full-opacity hold before the fade; defaults to 3000.
 * Every banner fades on its own: `null` holds for {@link ACTION_HOLD_MS}, and
 * `dismissLabel` no longer renders a close control.
 * @param props.anchor - optional surface to keep clear, e.g. the composer card.
 * A foreground dialog takes precedence over a background anchor.
 * @param props.onDone - called once the fade completes; unmount the toast here.
 * @returns the floating banner.
 */
export function Toast({
  text,
  detail: explicitDetail,
  icon,
  tone,
  anchor,
  holdMs: requestedHold,
  actions,
  dismissLabel,
  dismissible,
  detailsLabel,
  hideDetailsLabel,
  copyLabel,
  copiedLabel,
  onDone,
}: {
  text: string
  /** Optional full diagnostic text revealed via the inline Details toggle and Copy control. */
  detail?: string | undefined
  icon?: ReactNode
  tone?: 'success' | 'error' | 'warning' | undefined
  /** Keep the supplied control visible while showing its feedback. */
  anchor?: HTMLElement | null
  /** Null asks for the longer hold of a notice with a recovery action. */
  holdMs?: number | null | undefined
  actions?: readonly { label: string; prefix?: string; disabled?: boolean | undefined; onClick: () => void }[] | undefined
  /** Accessible label for the close button rendered on diagnostic or explicitly dismissible banners. */
  dismissLabel?: string | undefined
  /** Explicitly render the close button even on a short single-line notice. */
  dismissible?: boolean | undefined
  detailsLabel?: string | undefined
  hideDetailsLabel?: string | undefined
  copyLabel?: string | undefined
  copiedLabel?: string | undefined
  onDone: () => void
}) {
  const holdMs = requestedHold === undefined
    ? (tone === 'error' ? ERROR_HOLD_MS : HOLD_MS)
    : (requestedHold ?? ACTION_HOLD_MS)
  const zh = isChineseLocale()
  const { summary, detail } = partitionToastCopy(text, explicitDetail)
  const showClose = dismissible === true || detail !== undefined
  const closeLabel = showClose
    ? (dismissLabel !== undefined && dismissLabel !== '' ? dismissLabel : (zh ? '关闭' : 'Dismiss'))
    : undefined
  const effectiveDetailsLabel = detailsLabel ?? (zh ? '详情' : 'Details')
  const effectiveHideDetailsLabel = hideDetailsLabel ?? (zh ? '收起' : 'Hide')
  const effectiveCopyLabel = copyLabel ?? (zh ? '复制' : 'Copy')
  const effectiveCopiedLabel = copiedLabel ?? (zh ? '已复制' : 'Copied')

  const owner = useRef<HTMLSpanElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const [stack, setStack] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const paused = hovered || focused || expanded
  const elapsed = useRef(0)
  const duration = useRef(holdMs)
  const [animationElapsed, setAnimationElapsed] = useState(0)
  const latestOnDone = useRef(onDone)
  const latestVisible = useRef(visible)
  latestVisible.current = visible
  useLayoutEffect(() => { latestOnDone.current = onDone }, [onDone])
  useLayoutEffect(() => {
    const lease = acquireToastStack(document, css.stack as string)
    setStack(lease.element)
    return lease.release
  }, [])
  useLayoutEffect(() => {
    if (owner.current === null || surface.current === null) return
    return registerToastLayer(owner.current, surface.current, setVisible, anchor)
  }, [stack, text, anchor])
  useLayoutEffect(() => {
    duration.current = holdMs
    elapsed.current = 0
    setAnimationElapsed(0)
  }, [holdMs])
  useEffect(() => {
    setExpanded(false)
    setCopied(false)
  }, [text, explicitDetail])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => { setCopied(false) }, 1800)
    return () => { clearTimeout(timer) }
  }, [copied])
  useEffect(() => {
    if (!visible || paused) return
    const started = performance.now()
    const timer = setTimeout(() => { latestOnDone.current() }, Math.max(0, holdMs + FADE_MS - elapsed.current))
    return () => {
      clearTimeout(timer)
      if (duration.current !== holdMs) return
      elapsed.current += performance.now() - started
      if (!latestVisible.current) setAnimationElapsed(elapsed.current)
    }
  }, [holdMs, visible, paused])

  const handleCopy = (): void => {
    if (detail === undefined) return
    const write = navigator.clipboard?.writeText
    if (typeof write !== 'function') return
    void Promise.resolve(write.call(navigator.clipboard, detail)).then(() => {
      setCopied(true)
    }, () => {
      /* Clipboard denial is non-fatal for a diagnostic notice. */
    })
  }

  return <><span ref={owner} hidden data-dsh-toast-owner="" />{stack === null ? null : createPortal(
    <div
      ref={surface}
      className={css.toast}
      role="alert"
      aria-atomic="true"
      hidden={!visible}
      data-dsh-toast=""
      data-tone={tone}
      data-expanded={expanded ? 'true' : undefined}
      data-paused={paused ? 'true' : undefined}
      onMouseEnter={() => { setHovered(true) }}
      onMouseLeave={() => { setHovered(false) }}
      onFocus={() => { setFocused(true) }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        const activeMenu = event.currentTarget.ownerDocument.querySelector(
          '[data-menu-material]:not([aria-hidden="true"]):not([inert]):not([hidden]), [data-menu-popup]:not([aria-hidden="true"]):not([inert]):not([hidden]), [role="menu"]:not([aria-hidden="true"]):not([inert]):not([hidden])',
        )
        if (activeMenu === null) {
          event.preventDefault()
          event.stopPropagation()
        }
        latestOnDone.current()
      }}
      style={{
        '--dsh-toast-hold': `${String(holdMs)}ms`,
        '--dsh-toast-elapsed': `${String(animationElapsed)}ms`,
      } as CSSProperties}
    >
      {tone === 'success'
        ? <span className={`${css.icon} ${css.success}`} aria-hidden><IconCheckCircleOutlineRegular size={14} /></span>
        : tone === 'error'
          ? <span className={`${css.icon} ${css.error}`} aria-hidden><IconCloseCircleFillRegular size={14} /></span>
          : tone === 'warning'
            ? <span className={`${css.icon} ${css.warning}`} aria-hidden><IconWarningTriangleOutlineRegular size={14} /></span>
            : icon !== undefined
              ? <span className={css.icon} aria-hidden>{icon}</span>
              : <span className={`${css.icon} ${css.info}`} aria-hidden><IconInfoOutline16 size={14} /></span>}
      <div className={css.body}>
        <span className={css.text}>{summary}</span>
        {detail !== undefined && (
          <div className={css.tools}>
            <button
              type="button"
              className={css.toolButton}
              aria-expanded={expanded}
              onClick={() => { setExpanded(next => !next) }}
            >
              {expanded ? effectiveHideDetailsLabel : effectiveDetailsLabel}
            </button>
            <button type="button" className={css.toolButton} onClick={handleCopy}>
              {copied ? effectiveCopiedLabel : effectiveCopyLabel}
            </button>
          </div>
        )}
        {expanded && detail !== undefined && (
          <pre className={css.detail} data-dsh-toast-detail="">{detail}</pre>
        )}
      </div>
      {actions !== undefined && actions.length > 0 && (
        <span className={css.actions}>
          {actions.map(action => (
            <Fragment key={action.label}>
              {action.prefix !== undefined && action.prefix !== '' && (
                <span className={css.visuallyHidden}>{action.prefix}</span>
              )}
              <button type="button" className={css.action} disabled={action.disabled} onClick={action.onClick}>
                {action.label}
              </button>
            </Fragment>
          ))}
        </span>
      )}
      {closeLabel !== undefined && (
        <button
          type="button"
          className={css.close}
          aria-label={closeLabel}
          onClick={() => { latestOnDone.current() }}
        >
          <IconCloseOutlineRegular size={12} />
        </button>
      )}
    </div>,
    stack,
  )}</>
}
