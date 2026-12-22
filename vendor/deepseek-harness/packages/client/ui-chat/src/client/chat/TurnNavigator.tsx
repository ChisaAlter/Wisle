/** Fixed-pitch virtual turn rail with independent activation and scroll controls. */
import {
  forwardRef, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type FocusEvent, type ForwardedRef, type MouseEvent, type PointerEvent,
} from 'react'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import type { TurnRailItem } from './turn-rail-items.ts'
import css from './TurnNavigator.module.css'

interface TurnNavigatorProps {
  readonly items: readonly TurnRailItem[]
  readonly activeTurn: number | null
  /** Turn whose jump is still paging history in; its mark pulses. */
  readonly busyTurn: number | null
  /** False while parked inside a hidden resident slot; freezes ResizeObserver so marks never unmount. */
  readonly active?: boolean
  readonly onNavigate: (item: TurnRailItem) => void
  readonly onHiddenBlur?: () => void
  readonly t: ChatViewSlotProps['t']
}

/** Imperative controls for known turns; unknown turn numbers are ignored. */
export interface TurnNavigatorHandle {
  /** @param turn - turn to activate through the navigation callback. */
  activateTurn(turn: number): void
  /** @param turn - turn to center in the rail without navigating the transcript. */
  scrollToTurn(turn: number): void
}

/** Fixed pitch between neighbouring marks; overflow scrolls inside the frame. */
const TURN_SPACING_PX = 10
/** Rail padding above the first mark and below the last one, per end. */
const RAIL_INSET_PX = 6
/** Fade band the mask reserves at a scrollable end. */
const FADE_PX = 24

function resolveMarkIndex(target: EventTarget | null): number | undefined {
  if (!(target instanceof Element)) return undefined
  const button = target.closest<HTMLButtonElement>('button[data-index]')
  if (button === null) return undefined
  const raw = button.dataset.index
  if (raw === undefined) return undefined
  const index = Number(raw)
  return Number.isSafeInteger(index) && index >= 0 ? index : undefined
}

interface TurnMarkProps extends Pick<TurnNavigatorProps, 't'> {
  readonly slotKey: string
  readonly item: TurnRailItem
  readonly index: number
  readonly start: number
  readonly active: boolean
  readonly busy: boolean
  readonly previewId: string | undefined
}

const TurnMark = memo(function TurnMark({
  slotKey, item, index, start, active, busy, previewId, t,
}: TurnMarkProps) {
  const classes = [css.mark]
  if (item.anchor.kind === 'unloaded') classes.push(css.markUnloaded)
  if (active) classes.push(css.markActive)
  else if (previewId !== undefined) classes.push(css.markPreview)
  if (busy) classes.push(css.markBusy)
  return (
    <button
      data-index={index}
      data-slot-key={slotKey}
      type="button"
      className={classes.join(' ')}
      style={{ transform: `translateY(${String(start)}px)` }}
      aria-label={t(
        item.anchor.kind === 'loaded' ? 'chat.turnNavigation.jump' : 'chat.turnNavigation.jumpLoad',
        { turn: item.turn },
      )}
      aria-current={active ? 'true' : undefined}
      aria-busy={busy ? 'true' : undefined}
      aria-describedby={previewId}
    />
  )
})

function TurnNavigatorRail(
  { items, activeTurn, busyTurn, active = true, onNavigate, onHiddenBlur, t }: TurnNavigatorProps,
  ref: ForwardedRef<TurnNavigatorHandle>,
) {
  const [previewTurn, setPreviewTurn] = useState<number | null>(null)
  const [focusedTurn, setFocusedTurn] = useState<number | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const initialization = useRef({
    placed: false,
    index: 0,
    follow: null as { index: number; count: number; height: number } | null,
    publishOffset: null as ((offset: number, scrolling: boolean) => void) | null,
    writtenOffset: null as number | null,
  })
  /** Stable slot key currently held by the focused mark, and one retired slot when an off-window focused mark blurs. */
  const focusPoolRef = useRef<{
    focusedKey: string | null
    focusedIndex: number | null
    retiredKey: string | null
    inWindow: boolean
  }>({ focusedKey: null, focusedIndex: null, retiredKey: null, inWindow: true })
  /** While the pointer works the rail, follow must not move it under the hand. */
  const pointerInsideRef = useRef(false)
  const previewId = useId()
  const turnIndexes = useMemo(() => {
    const indexes = new Map<number, number>()
    items.forEach((item, index) => { indexes.set(item.turn, index) })
    return indexes
  }, [items])
  const activeIndex = activeTurn === null ? undefined : turnIndexes.get(activeTurn)
  useLayoutEffect(() => { initialization.current.index = activeIndex ?? 0 }, [activeIndex])
  const focusedIndex = focusedTurn === null ? undefined : turnIndexes.get(focusedTurn)
  const previewIndex = previewTurn === null ? undefined : turnIndexes.get(previewTurn)
  const onFocusChange = useCallback((turn: number | null, slotKey?: string) => {
    const pool = focusPoolRef.current
    if (turn === null) {
      if (pool.focusedKey !== null && !pool.inWindow) {
        pool.retiredKey = pool.focusedKey
      }
      pool.focusedKey = null
      pool.focusedIndex = null
    } else if (slotKey !== undefined) {
      pool.focusedKey = slotKey
      pool.focusedIndex = turnIndexes.get(turn) ?? null
      if (pool.retiredKey === slotKey) pool.retiredKey = null
    }
    setFocusedTurn(turn)
    setPreviewTurn(turn)
  }, [turnIndexes])
  const writeScrollTop = useCallback((target: number): void => {
    const element = scrollerRef.current
    if (element === null) return
    initialization.current.writtenOffset = target
    element.scrollTop = target
    initialization.current.publishOffset?.(target, false)
  }, [])
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLButtonElement>({
    count: items.length,
    enabled: items.length >= 2,
    useScrollendEvent: true,
    getScrollElement: useCallback(() => scrollerRef.current, []),
    getItemKey: useCallback((index: number) => index, []),
    estimateSize: () => TURN_SPACING_PX,
    initialRect: { width: 0, height: 0 },
    initialOffset: 0,
    scrollToFn: (offset) => {
      if (initialization.current.placed) writeScrollTop(offset)
    },
    observeElementOffset: (instance, notify) => {
      initialization.current.publishOffset = notify
      const element = instance.scrollElement
      if (element === null) {
        return () => {
          initialization.current.placed = false
          initialization.current.follow = null
          initialization.current.publishOffset = null
          initialization.current.writtenOffset = null
        }
      }
      let rafId: number | null = null
      let pendingScrolling = false
      const flushOffset = (): void => {
        rafId = null
        if (!activeRef.current) return
        const offset = element.scrollTop
        const written = initialization.current.writtenOffset
        if (written !== null && Math.abs(offset - written) < 0.5) {
          if (!pendingScrolling) initialization.current.writtenOffset = null
          return
        }
        initialization.current.writtenOffset = null
        notify(offset, pendingScrolling)
      }
      const scheduleRead = (scrolling: boolean): void => {
        pendingScrolling = scrolling
        if (typeof requestAnimationFrame !== 'function') {
          flushOffset()
          return
        }
        if (rafId === null) {
          rafId = requestAnimationFrame(flushOffset)
        }
      }
      const onScroll = (): void => { scheduleRead(true) }
      const onScrollEnd = (): void => { scheduleRead(false) }
      element.addEventListener('scroll', onScroll, { passive: true })
      element.addEventListener('scrollend', onScrollEnd, { passive: true })
      return () => {
        element.removeEventListener('scroll', onScroll)
        element.removeEventListener('scrollend', onScrollEnd)
        if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        initialization.current.placed = false
        initialization.current.follow = null
        initialization.current.publishOffset = null
        initialization.current.writtenOffset = null
      }
    },
    observeElementRect: (instance, notify) => {
      const element = instance.scrollElement
      const Observer = instance.targetWindow?.ResizeObserver
      if (element === null || Observer === undefined) return
      const observer = new Observer(([entry]) => {
        if (entry === undefined || !activeRef.current) return
        const box = entry.borderBoxSize[0]
        const rect = {
          width: Math.round(box?.inlineSize ?? entry.contentRect.width),
          height: Math.round(box?.blockSize ?? entry.contentRect.height),
        }
        // Ignore zero-height deliveries (e.g. when a resident slot hides behind content-visibility: hidden)
        // so the virtualizer never collapses its range and unmounts pooled TurnMarks.
        if (rect.height <= 0) return
        const initial = initialization.current
        if (!initial.placed) {
          const max = Math.max(0, instance.getTotalSize() - rect.height)
          const center = initial.index * TURN_SPACING_PX + RAIL_INSET_PX
          const target = Math.max(0, Math.min(max, center - rect.height / 2))
          initial.placed = true
          initial.follow = { index: initial.index, count: instance.options.count, height: rect.height }
          initial.writtenOffset = target
          element.scrollTop = target
          initial.publishOffset?.(target, false)
        }
        notify(rect)
      })
      observer.observe(element, { box: 'border-box' })
      return () => { observer.disconnect() }
    },
    paddingStart: RAIL_INSET_PX - TURN_SPACING_PX / 2,
    paddingEnd: RAIL_INSET_PX - TURN_SPACING_PX / 2,
    scrollPaddingStart: FADE_PX,
    scrollPaddingEnd: FADE_PX,
    overscan: 3,
    rangeExtractor: useCallback((range: Range) => {
      const indexes = defaultRangeExtractor(range)
      if (focusedIndex !== undefined) {
        focusPoolRef.current.inWindow = indexes.includes(focusedIndex)
        const last = Math.min(range.count - 1, focusedIndex + 1)
        for (let index = Math.max(0, focusedIndex - 1); index <= last; index++) {
          if (!indexes.includes(index)) indexes.push(index)
        }
        indexes.sort((left, right) => left - right)
      } else {
        focusPoolRef.current.inWindow = true
      }
      return indexes
    }, [focusedIndex]),
  })
  const scrollTop = virtualizer.scrollOffset ?? 0
  const viewHeight = virtualizer.scrollRect?.height ?? 0
  const virtualItems = virtualizer.getVirtualItems()
  const totalSize = virtualizer.getTotalSize()

  const scrollToIndex = useCallback((
    index: number, reveal: 'if-needed' | 'always',
  ): void => {
    const item = virtualizer.measurementsCache[index]
    const height = virtualizer.scrollRect?.height ?? 0
    if (item === undefined || height <= 0) return
    const current = virtualizer.scrollOffset ?? 0
    const center = item.start + item.size / 2
    if (reveal === 'if-needed') {
      const { scrollPaddingStart, scrollPaddingEnd } = virtualizer.options
      if (center >= current + scrollPaddingStart && center <= current + height - scrollPaddingEnd) return
    }
    const max = Math.max(0, virtualizer.getTotalSize() - height)
    const target = Math.max(0, Math.min(max, center - height / 2))
    if (Math.abs(target - current) >= 0.5) writeScrollTop(target)
  }, [virtualizer, writeScrollTop])

  useImperativeHandle(ref, (): TurnNavigatorHandle => ({
    activateTurn(turn) {
      const index = turnIndexes.get(turn)
      const item = index === undefined ? undefined : items[index]
      if (item !== undefined) onNavigate(item)
    },
    scrollToTurn(turn) {
      const index = turnIndexes.get(turn)
      if (index !== undefined) scrollToIndex(index, 'always')
    },
  }), [items, turnIndexes, onNavigate, scrollToIndex])

  useEffect(() => {
    if (!active) return
    if (viewHeight <= 0) {
      initialization.current.follow = null
      return
    }
    if (activeIndex === undefined || pointerInsideRef.current) return
    const previous = initialization.current.follow
    if (previous?.index === activeIndex && previous.count === items.length && previous.height === viewHeight) return
    initialization.current.follow = { index: activeIndex, count: items.length, height: viewHeight }
    if (typeof requestAnimationFrame !== 'function') {
      scrollToIndex(activeIndex, 'if-needed')
      return
    }
    const frame = requestAnimationFrame(() => {
      scrollToIndex(activeIndex, 'if-needed')
    })
    return () => { cancelAnimationFrame(frame) }
  }, [active, activeIndex, items.length, viewHeight, scrollToIndex])

  const handleMarksClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const index = resolveMarkIndex(event.target)
    const item = index === undefined ? undefined : items[index]
    if (item !== undefined) onNavigate(item)
  }, [items, onNavigate])

  const handleMarksPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const index = resolveMarkIndex(event.target)
    const item = index === undefined ? undefined : items[index]
    if (item !== undefined) setPreviewTurn(item.turn)
  }, [items])

  const handleMarksFocus = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const index = resolveMarkIndex(event.target)
    const item = index === undefined ? undefined : items[index]
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-index]') : null
    if (item !== undefined) onFocusChange(item.turn, button?.dataset.slotKey)
  }, [items, onFocusChange])

  const handleMarksBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Element && event.currentTarget.contains(event.relatedTarget)) return
    onFocusChange(null)
  }, [onFocusChange])

  if (items.length < 2) return null
  const preview = previewIndex === undefined ? undefined : items[previewIndex]
  const previewPosition = virtualItems.find(item => item.index === previewIndex)
  const fadeClasses = [css.scroller]
  if (scrollTop > 1) fadeClasses.push(css.fadeTop)
  if (scrollTop < totalSize - viewHeight - 1) fadeClasses.push(css.fadeBottom)
  const pool = focusPoolRef.current
  const reservedKey = focusedIndex !== undefined ? pool.focusedKey : null
  const retiredKey = pool.retiredKey
  let poolSlot = 0
  const nextPoolKey = (): string => {
    for (;;) {
      const candidate = `slot:${String(poolSlot++)}`
      if (candidate !== reservedKey && candidate !== retiredKey) return candidate
    }
  }
  return (
    <div className={css.slot}>
      <nav
        className={css.frame}
        aria-label={t('chat.turnNavigation.label')}
        onBlur={(event) => {
          // A width change can hide the focused mark without another element taking focus.
          if (active && event.relatedTarget === null && getComputedStyle(event.currentTarget).display === 'none') onHiddenBlur?.()
        }}
        onPointerEnter={() => { pointerInsideRef.current = true }}
        onPointerLeave={() => {
          pointerInsideRef.current = false
          setPreviewTurn(null)
        }}
      >
        <div ref={scrollerRef} className={fadeClasses.join(' ')}>
          <div
            className={css.marks}
            style={{ height: totalSize }}
            onClick={handleMarksClick}
            onPointerMove={handleMarksPointerMove}
            onFocus={handleMarksFocus}
            onBlur={handleMarksBlur}
          >
            {virtualItems.map(({ index, start }) => {
              const item = items[index]
              if (item === undefined) return null
              const markKey = index === focusedIndex && reservedKey !== null ? reservedKey : nextPoolKey()
              return (
                <TurnMark
                  key={markKey}
                  slotKey={markKey}
                  item={item}
                  index={index}
                  start={start}
                  active={item.turn === activeTurn}
                  busy={item.turn === busyTurn}
                  previewId={item.turn === previewTurn ? previewId : undefined}
                  t={t}
                />
              )
            })}
          </div>
        </div>
        {preview !== undefined && previewPosition !== undefined && (
          <div
            id={previewId}
            role="tooltip"
            className={css.preview}
            style={{
              '--turn-preview-center': `${String(previewPosition.start + previewPosition.size / 2 - scrollTop)}px`,
            } as CSSProperties}
          >
            <div className={css.previewPrompt}>
              {preview.prompt || t('chat.turnNavigation.turn', { turn: preview.turn })}
            </div>
            {preview.response !== '' && <div className={css.previewResponse}>{preview.response}</div>}
          </div>
        )}
      </nav>
    </div>
  )
}

/**
 * Fixed-pitch rail of every known Turn — loaded marks scroll, unloaded marks
 * page history in first — with hover and focus previews. Overflow scrolls
 * inside the frame, gradient fades marking each scrollable end, and the
 * active mark centers only outside the fade-free band while the pointer is
 * elsewhere. Previews follow pointer movement or focus, not scrolling under
 * a stationary pointer.
 */
export const TurnNavigator = memo(forwardRef(TurnNavigatorRail))
