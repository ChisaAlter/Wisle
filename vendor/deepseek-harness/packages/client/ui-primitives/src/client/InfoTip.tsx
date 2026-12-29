/**
 * Progressive-disclosure info icon (ⓘ) with a themed, portaled detail popover.
 * Supports hover (with pointer grace into the popover), click-to-pin toggle,
 * keyboard focus, Escape/Tab/outside-pointer dismissal, multiline paragraphs,
 * bullet lists (`• ` / `- `), dark/light themes, and narrow/mobile viewports.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent, PointerEvent, ReactElement, ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { IconInfoOutlineRegular } from './icons/index.tsx'
import { pointerModality } from './input-modality.ts'
import { placeTooltip, type TooltipSide } from './tooltip-placement.ts'
import { useDismissOnOutsidePointer } from './useDismissOnOutsidePointer.ts'
import { usePresence } from './usePresence.ts'
import css from './InfoTip.module.css'

/** Props for {@link InfoTip}. */
export interface InfoTipProps {
  /** Detailed explanation shown in the popover. Strings support `\n` paragraphs and `• ` / `- ` bullet lines. */
  content: ReactNode
  /** Optional heading rendered inside the popover above the body. */
  title?: string | undefined
  /** Feature or setting name used to build the accessible trigger label (`关于「X」的说明` / `About X`). */
  subject?: string | undefined
  /** Explicit accessible name for the trigger button; overrides the label synthesized from `subject`. */
  ariaLabel?: string | undefined
  /** Preferred popover side relative to the trigger (default `'bottom'`). */
  side?: TooltipSide | undefined
  /** Horizontal alignment for top/bottom placements (default `'center'`). */
  align?: 'center' | 'end' | undefined
  /** Hover open delay in ms (default `220`). */
  delayMs?: number | undefined
  /** Maximum popover width in px (default `320`, always bounded by viewport margins). */
  maxWidth?: number | undefined
  /** Size of the ⓘ glyph in px (default `13`). */
  iconSize?: number | undefined
  /** Additional className for the trigger button. */
  className?: string | undefined
  /** Disable opening the popover. */
  disabled?: boolean | undefined
}

const HOVER_CLOSE_GRACE_MS = 160

function defaultAriaLabel(subject?: string): string {
  if (!subject) return '说明'
  return /[\u4e00-\u9fff]/.test(subject) ? `关于「${subject}」的说明` : `About ${subject}`
}

type InfoBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }

function parseInfoText(text: string): InfoBlock[] {
  const blocks: InfoBlock[] = []
  let currentList: string[] | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      currentList = null
      continue
    }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line)
    if (bullet !== null) {
      if (currentList === null) {
        currentList = []
        blocks.push({ kind: 'list', items: currentList })
      }
      currentList.push(bullet[1]!)
    } else {
      currentList = null
      blocks.push({ kind: 'paragraph', text: line })
    }
  }
  return blocks
}

function renderInfoContent(content: ReactNode): ReactNode {
  if (typeof content !== 'string') return content
  const blocks = parseInfoText(content)
  if (blocks.length === 0) return null
  return blocks.map((block, index) => {
    if (block.kind === 'list') {
      return (
        <ul key={index} className={css.list}>
          {block.items.map((item, itemIndex) => (
            <li key={itemIndex} className={css.listItem}>{item}</li>
          ))}
        </ul>
      )
    }
    return <p key={index} className={css.paragraph}>{block.text}</p>
  })
}

/**
 * Progressive-disclosure info icon (ⓘ) for feature, setting, and toggle titles.
 */
export function InfoTip({
  content,
  title,
  subject,
  ariaLabel,
  side = 'bottom',
  align = 'center',
  delayMs = 220,
  maxWidth = 320,
  iconSize = 13,
  className,
  disabled = false,
}: InfoTipProps): ReactElement | null {
  const id = useId()
  const anchor = useRef<HTMLButtonElement | null>(null)
  const [pos, setPos] = useState<DOMRect | null>(null)
  const [requestedVisible, setRequestedVisible] = useState(false)
  const [pinned, setPinned] = useState(false)
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const triggers = useRef({ hoverAnchor: false, hoverPopover: false, focus: false })

  const visible = requestedVisible && pos !== null && !disabled

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current)
      openTimer.current = null
    }
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const openNow = useCallback(() => {
    if (disabled) return
    const el = anchor.current
    if (el === null) return
    clearTimers()
    setPos(el.getBoundingClientRect())
    setRequestedVisible(true)
  }, [clearTimers, disabled])

  const dismiss = useCallback(() => {
    clearTimers()
    triggers.current = { hoverAnchor: false, hoverPopover: false, focus: false }
    setPinned(false)
    setRequestedVisible(false)
  }, [clearTimers])

  const scheduleHoverClose = useCallback(() => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      if (!triggers.current.hoverAnchor && !triggers.current.hoverPopover && !triggers.current.focus && !pinned) {
        setRequestedVisible(false)
      }
    }, HOVER_CLOSE_GRACE_MS)
  }, [pinned])

  useEffect(() => {
    if (disabled) {
      clearTimers()
      triggers.current = { hoverAnchor: false, hoverPopover: false, focus: false }
      setPinned(false)
      setRequestedVisible(false)
      setPos(null)
    }
    return clearTimers
  }, [clearTimers, disabled])

  const handlePointerEnter = (e: PointerEvent<HTMLButtonElement>) => {
    if (disabled || e.pointerType === 'touch') return
    if (e.pointerType === 'mouse' && !window.matchMedia('(any-hover: hover)').matches) return
    triggers.current.hoverAnchor = true
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    if (visible) return
    if (delayMs <= 0) {
      openNow()
      return
    }
    if (openTimer.current !== null) clearTimeout(openTimer.current)
    openTimer.current = setTimeout(() => {
      openTimer.current = null
      openNow()
    }, delayMs)
  }

  const handlePointerLeave = () => {
    triggers.current.hoverAnchor = false
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current)
      openTimer.current = null
    }
    if (!pinned) scheduleHoverClose()
  }

  const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (disabled) return
    clearTimers()
    triggers.current.focus = false
    if (pinned) {
      setPinned(false)
      setRequestedVisible(false)
    } else {
      setPinned(true)
      openNow()
    }
  }

  const handleFocus = () => {
    if (disabled || pointerModality()) return
    triggers.current.focus = true
    openNow()
  }

  const handleBlur = () => {
    triggers.current.focus = false
    if (!pinned && !triggers.current.hoverAnchor && !triggers.current.hoverPopover) {
      setRequestedVisible(false)
    }
  }

  const handlePopoverPointerEnter = () => {
    triggers.current.hoverPopover = true
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const handlePopoverPointerLeave = () => {
    triggers.current.hoverPopover = false
    if (!pinned) scheduleHoverClose()
  }

  const resolvedAriaLabel = ariaLabel ?? defaultAriaLabel(subject ?? title)

  if (content == null || (typeof content === 'string' && content.trim() === '')) return null

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={clsx(css.trigger, className)}
        aria-label={resolvedAriaLabel}
        aria-expanded={visible}
        aria-describedby={visible ? id : undefined}
        disabled={disabled}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onClick={handleClick}
        onFocus={handleFocus}
        onBlur={handleBlur}
      >
        <IconInfoOutlineRegular size={iconSize} aria-hidden="true" />
      </button>
      {pos !== null && (
        <InfoTipPopover
          anchor={anchor}
          pos={pos}
          setPos={setPos}
          visible={visible}
          pinned={pinned}
          id={id}
          title={title}
          content={content}
          side={side}
          align={align}
          maxWidth={maxWidth}
          dismiss={dismiss}
          onPointerEnter={handlePopoverPointerEnter}
          onPointerLeave={handlePopoverPointerLeave}
        />
      )}
    </>
  )
}

function InfoTipPopover({
  anchor,
  pos,
  setPos,
  visible,
  pinned,
  id,
  title,
  content,
  side,
  align,
  maxWidth,
  dismiss,
  onPointerEnter,
  onPointerLeave,
}: {
  anchor: RefObject<HTMLButtonElement | null>
  pos: DOMRect
  setPos: (position: null) => void
  visible: boolean
  pinned: boolean
  id: string
  title: string | undefined
  content: ReactNode
  side: TooltipSide
  align: 'center' | 'end'
  maxWidth: number
  dismiss: () => void
  onPointerEnter: () => void
  onPointerLeave: () => void
}) {
  const { mounted, state } = usePresence(visible)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const renderedContent = useMemo(() => renderInfoContent(content), [content])

  useEffect(() => {
    const el = popoverRef.current
    if (!visible || el === null) return
    let size: ResizeObserverSize | undefined
    let anchorRect = pos
    const fit = () => {
      if (size === undefined) return
      const placement = placeTooltip({
        anchor: anchorRect,
        width: size.inlineSize,
        height: size.blockSize,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        side,
        align,
        gap: 8,
      })
      el.style.left = `${placement.left}px`
      el.style.top = `${placement.top}px`
      el.dataset.side = placement.side
      el.style.visibility = 'visible'
    }
    const updateAnchor = () => {
      if (anchor.current !== null) anchorRect = anchor.current.getBoundingClientRect()
      fit()
    }
    const observer = new ResizeObserver((entries) => {
      size = entries[0]?.borderBoxSize[0]
      fit()
    })
    observer.observe(el, { box: 'border-box' })
    window.addEventListener('resize', updateAnchor)
    window.addEventListener('scroll', updateAnchor, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateAnchor)
      window.removeEventListener('scroll', updateAnchor, true)
    }
  }, [align, anchor, pos, side, visible])

  useLayoutEffect(() => {
    const el = popoverRef.current
    if (el !== null) el.inert = !visible
  }, [visible])

  useEffect(() => {
    if (!mounted) setPos(null)
  }, [mounted, setPos])

  useDismissOnOutsidePointer(anchor, visible, dismiss, popoverRef)

  useEffect(() => {
    if (!visible) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
      }
      dismiss()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true) }
  }, [dismiss, visible])

  if (!mounted) return null

  return createPortal(
    <div
      ref={popoverRef}
      id={id}
      className={css.popover}
      role="tooltip"
      data-dsh-motion="fade"
      data-state={state}
      data-side={side}
      data-pinned={pinned || undefined}
      aria-hidden={visible ? undefined : true}
      style={{
        left: pos.left,
        top: pos.top,
        visibility: 'hidden',
        maxWidth: `min(${maxWidth}px, calc(100vw - 24px))`,
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={(e) => { e.stopPropagation() }}
    >
      {title && <div className={css.title}>{title}</div>}
      <div className={css.body}>{renderedContent}</div>
    </div>,
    document.body,
  )
}
