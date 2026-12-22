/**
 * Document-level floating find bar (Ctrl+F) and logical select-all banner (Ctrl+A)
 * for virtualized TranscriptViewport.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconCloseOutlineRegular, IconCopyOutlineRegular, IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import css from './TranscriptOverlays.module.css'

export interface TranscriptFindBarProps {
  readonly open: boolean
  readonly query: string
  readonly matchCount: number
  readonly activeIndex: number
  readonly truncated: boolean
  readonly focusTrigger: number
  readonly onQueryChange: (query: string) => void
  readonly onNext: () => void
  readonly onPrevious: () => void
  readonly onClose: () => void
  readonly t: ChatViewSlotProps['t']
}

/** Floating document-level find bar searching mounted and unmounted transcript blocks. */
export function TranscriptFindBar({
  open, query, matchCount, activeIndex, truncated, focusTrigger,
  onQueryChange, onNext, onPrevious, onClose, t,
}: TranscriptFindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    const input = inputRef.current
    if (input === null) return
    input.focus()
    input.select()
  }, [open, focusTrigger])

  if (!open) return null

  const hasQuery = query.length > 0
  const hasMatches = matchCount > 0
  const counterLabel = !hasQuery
    ? ''
    : !hasMatches
      ? t('chat.find.noMatches')
      : truncated
        ? t('chat.find.counterTruncated', { current: activeIndex + 1, total: matchCount })
        : t('chat.find.counter', { current: activeIndex + 1, total: matchCount })

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (event.shiftKey) onPrevious()
      else onNext()
    }
  }

  return (
    <div
      className={css.findBar}
      role="search"
      aria-label={t('chat.find.label')}
      data-chat-find-bar=""
    >
      <span className={css.findIcon} aria-hidden="true">
        <IconSearchOutlineRegular size={14} />
      </span>
      <input
        ref={inputRef}
        type="text"
        className={css.findInput}
        data-chat-find-input=""
        value={query}
        placeholder={t('chat.find.placeholder')}
        aria-label={t('chat.find.label')}
        spellCheck={false}
        onChange={event => { onQueryChange(event.target.value) }}
        onKeyDown={handleKeyDown}
      />
      {hasQuery && (
        <span
          className={hasMatches ? css.findCounter : `${css.findCounter} ${css.findCounterEmpty}`}
          data-chat-find-counter=""
          aria-live="polite"
        >
          {counterLabel}
        </span>
      )}
      <span className={css.findDivider} aria-hidden="true" />
      <button
        type="button"
        className={css.iconButton}
        aria-label={t('chat.find.previous')}
        data-chat-find-prev=""
        disabled={!hasMatches}
        onClick={onPrevious}
      >
        <IconChevronUpOutlineRegular size={14} />
      </button>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t('chat.find.next')}
        data-chat-find-next=""
        disabled={!hasMatches}
        onClick={onNext}
      >
        <IconChevronDownOutlineRegular size={14} />
      </button>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t('chat.find.close')}
        data-chat-find-close=""
        onClick={onClose}
      >
        <IconCloseOutlineRegular size={14} />
      </button>
    </div>
  )
}

export interface TranscriptSelectAllBarProps {
  readonly open: boolean
  readonly itemCount: number
  readonly copied: boolean
  readonly onCopy: () => void
  readonly onCancel: () => void
  readonly t: ChatViewSlotProps['t']
}

/** Restrained floating bar displayed during document-wide Ctrl+A logical selection. */
export function TranscriptSelectAllBar({
  open, itemCount, copied, onCopy, onCancel, t,
}: TranscriptSelectAllBarProps) {
  if (!open) return null
  return (
    <div
      className={css.selectAllBar}
      role="status"
      aria-live="polite"
      data-chat-select-all-bar=""
    >
      <span className={css.selectAllLabel}>
        {t('chat.selectAll.banner', { count: itemCount })}
      </span>
      <button
        type="button"
        className={`${css.selectAllAction} ${css.selectAllActionPrimary}`}
        data-chat-select-all-copy=""
        onClick={onCopy}
      >
        {copied ? <IconCheckOutlineRegular size={13} /> : <IconCopyOutlineRegular size={13} />}
        <span>{copied ? t('chat.selectAll.copied') : t('chat.selectAll.copy')}</span>
      </button>
      <button
        type="button"
        className={css.selectAllAction}
        data-chat-select-all-cancel=""
        onClick={onCancel}
      >
        {t('chat.selectAll.cancel')}
      </button>
    </div>
  )
}
