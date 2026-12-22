/** Shared approval presentation; each caller retains its decision policy and answer channel. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Button, Checkbox, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from './contract/slots.ts'
import css from './ApprovalPanel.module.css'
import { ApprovalWarning } from './ApprovalWarning.tsx'

/**
 * Minimum card height so the header strip, scrollable details body (>= 56px),
 * and action row remain legible even when the hidden empty composer is shorter
 * (~98px), while still matching a taller user-resized composer rect verbatim.
 */
const MIN_APPROVAL_CARD_HEIGHT_PX = 176

/** Untransformed distance from the offset root, summed through offset parents. */
function layoutTop(element: HTMLElement): number {
  let top = 0
  for (let node: HTMLElement | null = element; node !== null; node = node.offsetParent as HTMLElement | null) top += node.offsetTop
  return top
}

/**
 * Render one decision with caller-owned actions and an optional remember toggle.
 * @param props Request identity, copy, actions and correlated detail.
 * @returns The shared approval card, reset for each request.
 */
export function ApprovalCard(props: FactoryComponentPropsOf<'conversation.approval.card'>) {
  return <ApprovalFlow key={props.requestKey} {...props} />
}

function ApprovalFlow(props: FactoryComponentPropsOf<'conversation.approval.card'>) {
  const { requestKey, title, description, subject, warning, allowLabel, canAnswer, onAllow, onReject, remember, rejectCountdown, t } = props
  const detail = props.callId === undefined && props.details === undefined
    ? null
    : props.renderSlot('conversation.approval.detail', {
      ...(props.callId === undefined ? {} : { callId: props.callId }),
      ...(props.requester === undefined ? {} : { requester: props.requester }),
      ...(props.details === undefined ? {} : { details: props.details }),
    })
  const controls = props.renderSlot('conversation.approval.actions', {})
  const Portal = props.useDocumentPortal()
  const [answered, setAnswered] = useState(false)
  const [remembered, setRemembered] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    const card = root?.closest('[data-composer-seat]')?.querySelector<HTMLElement>(
      '[data-composer-resident] [data-composer-card], [data-chain-overlay-fallback="conversation.composer"] [data-composer-card]',
    )
    if (root === null || card == null) return
    // The hidden composer keeps its layout under the takeover, so its card's
    // insets inside the composer box place the approval card on the same rect.
    const frame = card.closest<HTMLElement>('[data-composer-resident], [data-chain-overlay-fallback="conversation.composer"]')
    const syncSize = () => {
      const box = card.getBoundingClientRect()
      const cardHeight = Math.max(box.height, MIN_APPROVAL_CARD_HEIGHT_PX)
      root.style.setProperty('--dsh-approval-card-width', `${box.width}px`)
      root.style.setProperty('--dsh-approval-card-height', `${cardHeight}px`)
      if (frame === null || frame.offsetHeight === 0) return
      // Layout offsets, not client rects: the card may still be gliding under a
      // transform, and the observer does not fire again when that motion ends.
      const top = layoutTop(card) - layoutTop(frame)
      root.style.setProperty('--dsh-approval-card-inset-top', `${top}px`)
      root.style.setProperty('--dsh-approval-card-inset-bottom', `${frame.offsetHeight - card.offsetHeight - top}px`)
    }
    const observer = new ResizeObserver(syncSize)
    observer.observe(card)
    if (frame !== null) observer.observe(frame)
    syncSize()
    return () => observer.disconnect()
  }, [])
  const waiting = useRef(false)
  const active = useRef(true)
  const composing = useRef(false)
  const compositionEnded = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  useEffect(() => {
    setSubmitError(null)
  }, [requestKey])
  const currentAllow = remembered && remember !== undefined ? remember.onAllow : onAllow
  const currentReject = remembered && remember !== undefined ? remember.onReject : onReject
  const answer = useCallback((send: () => Promise<void>): void => {
    if (waiting.current || !canAnswer()) return
    waiting.current = true
    setSubmitError(null)
    setAnswered(true)
    void send().catch((error: unknown) => {
      if (!active.current || !canAnswer()) return
      waiting.current = false
      setAnswered(false)
      const detail = error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : ''
      setSubmitError(detail ? `${t('submitFailed')}: ${detail}` : t('submitFailed'))
    })
  }, [canAnswer, t])
  const keydown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const element = event.target as Element
    if (event.defaultPrevented || !event.currentTarget.contains(document.activeElement)
      || element.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null) return
    if (event.key !== 'Enter') return
    if (element.closest('button, a[href], [role="button"]') !== null) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    // oxlint-disable-next-line typescript/no-deprecated -- IME 229 covers engines without isComposing.
    if (event.repeat || composing.current || compositionEnded.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    answer(currentAllow)
  }
  const answerReject = useCallback(() => { answer(currentReject) }, [answer, currentReject])
  const answerAllow = useCallback(() => { answer(currentAllow) }, [answer, currentAllow])
  const clearCountdown = answered ? undefined : rejectCountdown?.onClear
  let rejectLabel = t('reject')
  if (rejectCountdown !== undefined) {
    const seconds = Math.max(0, Math.ceil(rejectCountdown.remainingMs / 1000))
    rejectLabel = t('rejectCountdown', { seconds })
  }
  return (
    <div ref={rootRef} className={css.root} data-approval-key={requestKey} aria-busy={answered}
      onKeyDown={keydown}
      onKeyUpCapture={() => { compositionEnded.current = false }}
      onCompositionStartCapture={() => { composing.current = true }}
      onCompositionEndCapture={() => { composing.current = false; compositionEnded.current = true }}>
      <div
        className={[css.card, subject !== undefined && css.withSubject, remember !== undefined && css.withRemember].filter(Boolean).join(' ')}
        onMouseMove={clearCountdown}
        onFocusCapture={clearCountdown}
        onKeyDownCapture={clearCountdown}
      >
        <div className={css.strip}><StateDot state={answered ? 'ongoing' : 'warning'} />{t('waiting')}</div>
        <div
          className={css.body}
          data-approval-scroll=""
          tabIndex={0}
          role="group"
          aria-label={t('detail.aria')}
        >
          {subject !== undefined && <div className={css.subject}>
            {subject.icon !== undefined && <img src={subject.icon} alt="" width={40} height={40} draggable={false} />}
            <strong>{subject.name}</strong>
          </div>}
          <div className={css.heading}>
            <div className={css.headline}>{title}</div>
            {warning !== undefined && <ApprovalWarning warning={warning} Portal={Portal} />}
          </div>
          {description !== undefined && <p className={css.description}>{description}</p>}
          {detail !== null && <div className={css.command}>{detail}</div>}
        </div>
        {submitError !== null && <div className={css.submitError} role="alert">{submitError}</div>}
        <div className={css.actionRow}>
          {controls !== null && <div className={css.sessionControls}>{controls}</div>}
          {remember !== undefined && (
            <Checkbox
              className={css.remember}
              checked={remembered}
              disabled={answered}
              label={subject === undefined ? t('rememberChoice') : t('rememberChoiceForApp')}
              onChange={setRemembered}
            />
          )}
          <div className={css.actions}>
            <Button variant="outline" className={css.reject} disabled={answered} onClick={answerReject}>
              {rejectLabel}
            </Button>
            <Button variant="primary" disabled={answered} onClick={answerAllow}>
              {allowLabel ?? t(remember === undefined ? 'allowOnce' : 'allow')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
