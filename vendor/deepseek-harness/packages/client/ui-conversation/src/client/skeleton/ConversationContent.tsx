import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react'
import clsx from 'clsx'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ConversationContentProps, ConversationViewsProps, ConversationWidthControlsInputProps, InputZone } from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import {
  canCollapseComposer, INITIAL_COMPOSER_COLLAPSE_STATE, isComposerCollapsed,
  pinComposerExpanded, reduceComposerScroll,
  type ComposerCollapseGuards, type ComposerScrollSample,
} from './composer-scroll-collapse.ts'
import css from './ConversationRoot.module.css'
import { readWidthPreference, resolveContentWidth } from './ConversationWidthControls.tsx'

function setPixels(element: HTMLElement, property: string, pixels: number): void {
  const value = `${pixels}px`
  if (element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value)
}

interface CenterSizeSeed {
  column: string
  width: string
  height: string
  seatHeight?: number
}

// Replacing a Session does not replace the center column. Seed its next body
// before editor focus forces the first layout. The new observers still own all
// measurements (including a simultaneous resize). Embedded occurrences keep
// their own axes, while main sessions read the global persisted width
// preference freshly so a customized column never flashes default width.
const centerSizes = new WeakMap<Element, CenterSizeSeed>()
const expandedHeights = new WeakMap<ConversationContentProps['useInput'], number>()

function readCenterSize(): CenterSizeSeed | undefined {
  if (typeof document === 'undefined') return undefined
  const center = document.querySelector('[data-dsh-frame-region="center"]')
  return center === null ? undefined : centerSizes.get(center)
}

const POPOVER_SELECTOR = '[data-trigger-menu], [aria-expanded="true"], [data-composer-overlay] [data-dsh-motion="popover"]:not([aria-hidden="true"])'

function scanNonFlowScrollerFlags(
  scroller: HTMLElement,
  seat: HTMLElement,
): { hasOverlay: boolean; followingTail: boolean } {
  let hasOverlay = false
  let followingTail = false
  const visit = (el: Element): void => {
    for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
      if (child === seat || isChatFlowBoundary(child)) continue
      if (!hasOverlay && child.hasAttribute('data-conversation-composer-overlay')) hasOverlay = true
      if (!followingTail && child.hasAttribute('data-chat-following-tail')) followingTail = true
      if (hasOverlay && followingTail) return
      visit(child)
      if (hasOverlay && followingTail) return
    }
  }
  visit(scroller)
  return { hasOverlay, followingTail }
}

function hasDomCollapseBlockers(seat: HTMLElement, scroller: HTMLElement): boolean {
  return (
    scanNonFlowScrollerFlags(scroller, seat).hasOverlay
    || seat.querySelector(POPOVER_SELECTOR) !== null
  )
}

function isChatFlowBoundary(el: Element): boolean {
  return el.hasAttribute('data-chat-flow') || el.getAttribute('data-slot') === 'conversation.chat.flow'
}

function observeNonFlowTree(observer: MutationObserver, el: Element, seat: HTMLElement): void {
  if (el === seat || isChatFlowBoundary(el)) return
  observer.observe(el, { childList: true })
  for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
    observeNonFlowTree(observer, child, seat)
  }
}

const ComposerInputDock = memo(function ComposerInputDock({
  session,
  useInput,
  renderSlot,
}: {
  session: InputZone['session'] | undefined
  useInput: ConversationContentProps['useInput']
  renderSlot: ConversationContentProps['renderSlot']
}) {
  const inputState = useInput(s => s)
  if (session === undefined || inputState === undefined) return null
  return (
    <div className={css.composerDockSlot} data-composer-dock-slot="">
      {renderSlot('conversation.input.dock', { session, input: inputState })}
    </div>
  )
})

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', {})
}

function NoConversationWidthControls() {
  return null
}

// Only the width controls need a second render when the ref attaches. Keep
// the whole session, composer and their factory outlets out of that update.
function ConversationBody({ sessionId, variant, phase, WidthControls, children }:
  Pick<ConversationContentProps, 'sessionId' | 'variant' | 'phase'> & {
    WidthControls: ComponentType<ConversationWidthControlsInputProps>
    children: ReactNode
  }) {
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const [initialBodyStyle] = useState<CSSProperties | undefined>(() => {
    if (variant === 'embedded') return undefined
    const size = readCenterSize()
    if (size === undefined) return undefined
    const style: Record<string, string> = {}
    if (size.column) style['--dsh-conversation-column-width'] = size.column
    if (size.width) style['--dsh-conversation-viewport-width'] = size.width
    if (size.column) {
      const preference = readWidthPreference()
      if (preference !== null) {
        const column = Number.parseFloat(size.column)
        if (Number.isFinite(column) && column > 0) {
          style['--dsh-chat-user-width'] = `${resolveContentWidth(column, preference)}px`
        }
      }
    }
    return Object.keys(style).length === 0 ? undefined : style as CSSProperties
  })
  return (
    <div ref={setBody} style={initialBodyStyle} className={clsx(css.body, variant === 'embedded' && css.embeddedBody)}
      data-conversation-content="" data-conversation-session={sessionId} data-conversation-variant={variant}
      data-conversation-region="chat" data-content-phase={phase}>
      {children}
      <WidthControls container={body} phase={phase} />
    </div>
  )
}

/**
 * Render the shared Conversation body and its occurrence-selected local Components.
 * @param props - Factory input, standard Session sources, and Conversation seats.
 * @returns the Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId, phase, hero, useSession, useSessions, useConversation, useSessionStatus,
    useWorkspaces, useInput, useComposerBlock, renderSlot, renderSlotChain,
    moveDraft, selectNoDirectory, openWithDraft, t, useFactorySlot,
  } = props
  const session = useSession(snapshot => snapshot)
  const hasActiveTargets = useConversation(snapshot => snapshot.activeTargets.size > 0)
  const shellPhase = session === undefined || hasActiveTargets === undefined
    ? 'blank'
    : (hasActiveTargets || (!session.blank && !session.awaitingFirstTurn) || session.running)
      ? 'active'
      : session.promptAttempted ? 'engaging' : 'blank'
  const presentationOwned = useSessions(s =>
    sessionId !== undefined && s.byId[sessionId]?.presentation !== undefined,
  )
  // An embedded plugin-owned session (e.g. a blank Project coordinator) never
  // shows the generic welcome hero or workspace gate.
  const effectiveHero = props.variant === 'embedded' && presentationOwned ? false : hero
  const effectivePhase = props.variant === 'embedded' && presentationOwned && phase === 'hero' ? 'active' : phase
  const Views = useFactorySlot('views', ConversationSessionView)
  const WidthControls = useFactorySlot('widthControls', NoConversationWidthControls)
  const pendingInteraction = useSessionStatus(snapshot =>
    sessionId === undefined ? undefined : snapshot.get(sessionId)?.pendingInteraction)
  const hasMultilineOrAttachment = useInput(s =>
    /[\r\n]/.test(s.draft) || s.attachmentIds.length > 0,
  ) === true
  const hasEditSession = useInput(s => s.edit != null) === true
  const cwd = useSessions(s => sessionId === undefined ? undefined : sessionWorkingDirectory(s.byId[sessionId]))
  const workspacesPhase = useWorkspaces(s => s.phase)
  const scratchCwd = useWorkspaces(s => s.scratchCwd)
  const sessionWorkspaceId = useWorkspaces(s =>
    sessionId === undefined ? undefined : s.items.find(workspace => workspace.sessionIds.includes(sessionId))?.workspaceId,
  )
  const sessionWorkspaceTitle = useWorkspaces(s =>
    sessionId === undefined ? undefined : s.items.find(workspace => workspace.sessionIds.includes(sessionId))?.title,
  )
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const composerBlock = useComposerBlock(block => block)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const [pendingNoDirectory, setPendingNoDirectory] = useState(false)
  const pickerAnchor = useRef<HTMLButtonElement>(null)
  const pendingWorkspaceTitle = useWorkspaces(s =>
    pendingWorkspaceId === undefined ? undefined : s.items.find(workspace => workspace.workspaceId === pendingWorkspaceId)?.title,
  )
  const hasPendingWorkspace = useWorkspaces(s =>
    pendingWorkspaceId !== undefined && s.items.some(workspace => workspace.workspaceId === pendingWorkspaceId),
  )

  const [collapseState, setCollapseState] = useState(INITIAL_COMPOSER_COLLAPSE_STATE)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const seatRef = useRef<HTMLDivElement | null>(null)
  const useInputRef = useRef(useInput)
  useInputRef.current = useInput
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  // Chat reads the reserve in its layout effect, before the sibling seat's
  // ref attaches. Seed the host at creation so the first focus layout already
  // includes it. The observer owns all subsequent changes, including adoption.
  const [initialSeatMetrics] = useState(() => {
    if (props.variant !== 'main') return { height: 0, style: undefined as CSSProperties | undefined }
    const centerSize = readCenterSize()
    const style: Record<string, string> = {}
    if (centerSize?.height) style['--dsh-conversation-viewport-height'] = centerSize.height
    const activeDocked = effectivePhase === 'active' && !effectiveHero
    const height = activeDocked
      ? (sessionId !== undefined ? expandedHeights.get(useInput) : undefined) ?? centerSize?.seatHeight
      : undefined
    if (height !== undefined && height > 0) {
      const pixels = `${height}px`
      style['--dsh-composer-live-height'] = pixels
      style['--dsh-composer-height'] = pixels
      style['--dsh-composer-reserve'] = pixels
    }
    return {
      height: height !== undefined && height > 0 ? height : 0,
      style: Object.keys(style).length === 0 ? undefined : style as CSSProperties,
    }
  })
  const initialSeat = initialSeatMetrics.style
  const expandedReserveRef = useRef(initialSeatMetrics.height)
  const collapsedRef = useRef(false)
  const guardsRef = useRef<ComposerCollapseGuards>({
    activePhase: false,
    hasOverlay: false,
    hasPendingInteraction: false,
    hasMultilineOrAttachment: false,
    hasEditSession: false,
    hasOpenPopover: false,
  })
  const prevScrollTopRef = useRef(0)
  const prevScrollHeightRef = useRef(0)

  const staticGuards: ComposerCollapseGuards = {
    activePhase: effectivePhase === 'active' && !effectiveHero,
    hasOverlay: false,
    hasPendingInteraction: pendingInteraction !== undefined,
    hasMultilineOrAttachment,
    hasEditSession,
    hasOpenPopover: false,
  }
  const effectiveCollapsed = isComposerCollapsed(collapseState, staticGuards)
  collapsedRef.current = effectiveCollapsed
  guardsRef.current = staticGuards

  useEffect(() => {
    setCollapseState(INITIAL_COMPOSER_COLLAPSE_STATE)
    // The first size report or scroll sample establishes the baseline without
    // forcing layout during a session switch.
    prevScrollTopRef.current = 0
    prevScrollHeightRef.current = 0
  }, [sessionId, effectivePhase, effectiveHero])

  useEffect(() => {
    if (!canCollapseComposer(staticGuards)) {
      setCollapseState(prev => (prev.mode === 'collapsed' ? INITIAL_COMPOSER_COLLAPSE_STATE : prev))
    }
  }, [
    staticGuards.activePhase,
    staticGuards.hasPendingInteraction,
    staticGuards.hasMultilineOrAttachment,
    staticGuards.hasEditSession,
  ])

  useEffect(() => {
    if (!effectiveCollapsed) return
    const seat = seatRef.current
    const scroller = scrollerRef.current
    if (seat === null || scroller === null) return
    const checkDomGuards = () => {
      if (hasDomCollapseBlockers(seat, scroller)) {
        setCollapseState(prev => (prev.mode === 'collapsed' ? INITIAL_COMPOSER_COLLAPSE_STATE : prev))
      }
    }
    checkDomGuards()
    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver((records, obs) => {
      for (const record of records) {
        if (record.type !== 'childList' || seat.contains(record.target)) continue
        for (const added of record.addedNodes) {
          if (added instanceof Element) observeNonFlowTree(obs, added, seat)
        }
      }
      checkDomGuards()
    })
    observer.observe(seat, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'aria-hidden'],
    })
    observeNonFlowTree(observer, scroller, seat)
    return () => { observer.disconnect() }
  }, [effectiveCollapsed])

  // One observer supplies scroll padding, mask, turn rail, session panel and
  // return-to-bottom position. Keep the callback ref stable when the first
  // blank session fills the resident body outlet.
  const seatCleanup = useRef<(() => void) | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatCleanup.current?.()
    seatCleanup.current = null
    const scroller = scrollerRef.current
      ?? seat?.closest('[data-conversation-content]')?.querySelector<HTMLDivElement>('[data-conversation-scroll]')
      ?? null
    if (seat === null || scroller === null) return
    scrollerRef.current = scroller
    seatRef.current = seat
    const content = scroller.closest<HTMLElement>('[data-conversation-content]')
    const center = props.variant === 'embedded' ? null : content?.closest('[data-dsh-frame-region="center"]') ?? null
    const size = center === null ? undefined : centerSizes.get(center)
    if (content !== null && size !== undefined) {
      if (size.column) content.style.setProperty('--dsh-conversation-column-width', size.column)
      if (size.width) content.style.setProperty('--dsh-conversation-viewport-width', size.width)
      if (size.height) scroller.style.setProperty('--dsh-conversation-viewport-height', size.height)
      if (size.column && !content.dataset.composerUserWidth) {
        const preference = readWidthPreference()
        const column = Number.parseFloat(size.column)
        if (preference !== null && Number.isFinite(column) && column > 0) {
          setPixels(content, '--dsh-chat-user-width', resolveContentWidth(column, preference))
        }
      }
    }
    let prevBorderWidth: number | undefined
    let prevEndInset = 0
    const activeFlips: Animation[] = []
    const cancelFlips = () => {
      for (const anim of activeFlips) {
        anim.cancel()
      }
      activeFlips.length = 0
    }
    const animateEndReserveFlip = (nextBorderWidth: number, nextEndInset: number) => {
      const deltaInset = nextEndInset - prevEndInset
      const sameOuterWidth = nextBorderWidth === prevBorderWidth
      prevBorderWidth = nextBorderWidth
      prevEndInset = nextEndInset
      if (!sameOuterWidth || Math.abs(deltaInset) < 1) return
      // Restoring a docked Session should paint directly at its saved position.
      if (!scroller.querySelector('[data-session-panel-moving]')) return
      if (
        document.documentElement.hasAttribute('data-dsh-minimal')
        || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
      ) return
      // Single-layout commit + compositor-only FLIP compensation: the centered
      // transcript column and composer stack shift horizontally by delta/2 at
      // constant width, so translating from +delta/2 -> 0 glides smoothly with
      // zero per-frame reflow.
      const shiftX = deltaInset / 2
      cancelFlips()
      const targets: Array<HTMLElement | null> = [
        scroller.querySelector<HTMLElement>('[data-chat-flow]'),
        stackRef.current,
      ]
      for (const target of targets) {
        if (target === null || typeof target.animate !== 'function') continue
        const anim = target.animate(
          [{ transform: `translateX(${shiftX}px)` }, { transform: 'translateX(0)' }],
          { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
        activeFlips.push(anim)
      }
    }
    const readDomGuards = (hasOverlay?: boolean): ComposerCollapseGuards => ({
      ...guardsRef.current,
      hasOverlay: hasOverlay ?? scanNonFlowScrollerFlags(scroller, seat).hasOverlay,
      hasOpenPopover: seat.querySelector(POPOVER_SELECTOR) !== null,
    })
    let scrollFrame = 0
    const flushScroll = () => {
      scrollFrame = 0
      const flags = scanNonFlowScrollerFlags(scroller, seat)
      const guards = readDomGuards(flags.hasOverlay)
      const sample: ComposerScrollSample = {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        prevScrollTop: prevScrollTopRef.current,
        prevScrollHeight: prevScrollHeightRef.current,
        followingTail: flags.followingTail,
      }
      prevScrollTopRef.current = sample.scrollTop
      prevScrollHeightRef.current = sample.scrollHeight
      setCollapseState((prev) => {
        const next = reduceComposerScroll(prev, sample, guards)
        return next.mode === prev.mode && next.pinnedScrollTop === prev.pinnedScrollTop ? prev : next
      })
    }
    const onScroll = () => {
      if (scrollFrame !== 0) return
      scrollFrame = requestAnimationFrame(flushScroll)
    }
    const onScrollEnd = () => {
      if (scrollFrame !== 0) {
        cancelAnimationFrame(scrollFrame)
        scrollFrame = 0
      }
      flushScroll()
    }
    let frame = 0
    const observer = new ResizeObserver((entries) => {
      const seatBox = entries.find(entry => entry.target === seat)?.borderBoxSize?.[0]
      const viewportBox = entries.find(entry => entry.target === scroller)?.borderBoxSize?.[0]
      // Read before publishing anything. Only the viewport needs a client-box
      // measurement (includes the end inset, excludes the scrollbar gutter).
      if (prevScrollHeightRef.current === 0) {
        prevScrollTopRef.current = scroller.scrollTop
        prevScrollHeightRef.current = scroller.scrollHeight
      }
      if (viewportBox !== undefined) {
        const width = scroller.clientWidth
        const height = scroller.clientHeight
        const borderWidth = Math.round(viewportBox.inlineSize)
        if (borderWidth > 0) {
          const endInset = Number.parseFloat(getComputedStyle(scroller).paddingInlineEnd) || 0
          animateEndReserveFlip(borderWidth, endInset)
        }
        if (content !== null && width > 0) setPixels(content, '--dsh-conversation-viewport-width', width)
        if (height > 0) setPixels(scroller, '--dsh-conversation-viewport-height', height)
      }
      if (seatBox !== undefined) {
        const height = Math.round(seatBox.blockSize)
        // A hidden container (e.g. background desktop tab) reports 0px; keep
        // the last positive reserve and live heights instead of clobbering them.
        if (height > 0) {
          setPixels(scroller, '--dsh-composer-live-height', height)
          setPixels(scroller, '--dsh-composer-height', height)
          // Freeze the expanded reserve while collapsed: shrinking the scroll
          // range would clamp scrollTop and trigger an expand/collapse loop.
          // In non-chat views reserve changes resize the observed content box.
          // Commit only the latest captured height outside observer delivery.
          if (!collapsedRef.current || expandedReserveRef.current === 0) {
            expandedReserveRef.current = height
            // Only record the bottom-docked composer height from an active
            // non-hero session; a full-viewport hero seat must never seed the
            // docked reserve of the next active session.
            if (center !== null && guardsRef.current.activePhase) {
              if (sessionIdRef.current !== undefined) expandedHeights.set(useInputRef.current, height)
              const prev = centerSizes.get(center)
              if (prev !== undefined) prev.seatHeight = height
              else centerSizes.set(center, { column: '', width: '', height: '', seatHeight: height })
            }
            if (frame === 0) {
              frame = requestAnimationFrame(() => {
                frame = 0
                setPixels(scroller, '--dsh-composer-reserve', expandedReserveRef.current)
              })
            }
          }
        }
      }
      if (collapsedRef.current) {
        const domGuards = readDomGuards()
        if (domGuards.hasOverlay || domGuards.hasOpenPopover) {
          setCollapseState(prev => (prev.mode === 'collapsed' ? INITIAL_COMPOSER_COLLAPSE_STATE : prev))
        }
      }
    })
    observer.observe(seat, { box: 'border-box' })
    // Observe content-box so both viewport resizes (clientWidth) and end-reserve
    // padding changes (paddingInlineEnd FLIP) notify without a second observer.
    observer.observe(scroller, { box: 'content-box' })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('scrollend', onScrollEnd, { passive: true })

    // A viewport-positioned child does not participate in its DOM parent's
    // native wheel chain. Preserve footer scrolling, while answer fields and
    // takeover bodies retain their own scroll until they reach a boundary.
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.deltaY === 0
        || getComputedStyle(seat).position !== 'absolute') return
      let target = event.target instanceof Element ? event.target : null
      while (target !== null && target !== seat) {
        if (target instanceof HTMLElement) {
          const style = getComputedStyle(target)
          if (/^(auto|scroll)$/.test(style.overflowY)) {
            const floor = target.scrollHeight - target.clientHeight
            if ((event.deltaY < 0 && target.scrollTop > 0)
              || (event.deltaY > 0 && target.scrollTop < floor)
              || style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') return
          }
        }
        target = target.parentElement
      }
      const lineHeight = Number.parseFloat(getComputedStyle(scroller).lineHeight) || 24
      const delta = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? lineHeight : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? scroller.clientHeight : 1)
      scroller.scrollBy({ top: delta })
      event.preventDefault()
    }
    seat.addEventListener('wheel', onWheel, { passive: false })
    seatCleanup.current = () => {
      if (center !== null && content !== null) {
        const column = content.style.getPropertyValue('--dsh-conversation-column-width')
        const width = content.style.getPropertyValue('--dsh-conversation-viewport-width')
        const height = scroller.style.getPropertyValue('--dsh-conversation-viewport-height')
        const prev = centerSizes.get(center)
        const seatHeight = guardsRef.current.activePhase && expandedReserveRef.current > 0
          ? expandedReserveRef.current
          : prev?.seatHeight
        if (column && width && height) {
          centerSizes.set(center, { column, width, height, ...(seatHeight === undefined ? {} : { seatHeight }) })
        } else if (seatHeight !== undefined) {
          centerSizes.set(center, {
            column: prev?.column ?? '',
            width: prev?.width ?? '',
            height: prev?.height ?? '',
            seatHeight,
          })
        }
      }
      observer.disconnect()
      cancelFlips()
      cancelAnimationFrame(frame)
      cancelAnimationFrame(scrollFrame)
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('scrollend', onScrollEnd)
      seat.removeEventListener('wheel', onWheel)
      scroller.style.removeProperty('--dsh-composer-live-height')
      scroller.style.removeProperty('--dsh-composer-height')
      scroller.style.removeProperty('--dsh-conversation-viewport-height')
      if (scrollerRef.current === scroller) scrollerRef.current = null
      if (seatRef.current === seat) seatRef.current = null
    }
  }, [props.variant])

  // A no-directory task is a Session living in the Host scratch cwd with no
  // Workspace membership. Membership alone is not enough: a blank Session
  // whose Workspace was deleted from the sidebar is also unaccounted, and that
  // one must fall back to "Choose workspace", never unlock the composer.
  const cloudSession = sessionId !== undefined && sessionId.startsWith('cloud:')
  const noDirectorySession = sessionId !== undefined
    && !presentationOwned
    && workspacesPhase === 'ready'
    && sessionWorkspaceId === undefined
    && ((scratchCwd !== undefined && cwd === scratchCwd)
      || (cloudSession && (cwd === undefined || cwd === '')))

  // Clear the pending pick once the session lands in it, or when the picked
  // workspace disappears from a ready list (deleted from the sidebar).
  useEffect(() => {
    if (pendingWorkspaceId === undefined) return
    if (sessionWorkspaceId === pendingWorkspaceId
      || (workspacesPhase === 'ready' && !hasPendingWorkspace)) {
      setPendingWorkspaceId(undefined)
    }
  }, [pendingWorkspaceId, sessionWorkspaceId, workspacesPhase, hasPendingWorkspace])

  useEffect(() => {
    if (pendingNoDirectory && noDirectorySession) setPendingNoDirectory(false)
  }, [pendingNoDirectory, noDirectorySession])

  const stackRef = useRef<HTMLDivElement>(null)
  const previousComposer = useRef<{ sessionId: typeof sessionId; hero: boolean; top: number } | null>(null)
  useLayoutEffect(() => {
    const previous = previousComposer.current
    if (!effectiveHero && (previous?.hero !== true || previous.sessionId !== sessionId || !session?.promptAttempted)) {
      previousComposer.current = null
      return
    }
    const stack = stackRef.current
    const card = stack?.querySelector<HTMLElement>('[data-composer-card]')
    if (stack === null || card === undefined || card === null) return
    const top = card.getBoundingClientRect().top
    if (!effectiveHero && previous !== null && !document.documentElement.hasAttribute('data-dsh-minimal')) {
      // The first-send commit mounts the transcript, running chrome and dock
      // projections, and the main thread can stay busy with that work for
      // several frames. The glide therefore starts in this same commit, before
      // paint: a compositor transform keeps moving while the main thread works,
      // where a timer-released start waited for it and froze the card
      // mid-column. The dock reserves its rows, so the target does not move.
      stack.style.setProperty('--dsh-composer-enter-offset', `${previous.top - top}px`)
      stack.dataset.composerEntering = ''
    }
    previousComposer.current = { sessionId, hero: effectiveHero, top }
  }, [effectiveHero, sessionId, session?.promptAttempted])
  useLayoutEffect(() => {
    const stack = stackRef.current
    if (stack === null) return
    const finish = () => {
      delete stack.dataset.composerEntering
      stack.style.removeProperty('--dsh-composer-enter-offset')
    }
    const onEnd = (event: AnimationEvent) => {
      if (event.target === stack) finish()
    }
    stack.addEventListener('animationend', onEnd)
    stack.addEventListener('animationcancel', onEnd)
    // Keep the starting rectangle current through window and draft resizing.
    const observer = effectiveHero ? new ResizeObserver(() => {
      const card = stack.querySelector<HTMLElement>('[data-composer-card]')
      if (card !== null) previousComposer.current = { sessionId, hero: effectiveHero, top: card.getBoundingClientRect().top }
    }) : null
    if (observer !== null) {
      observer.observe(stack)
      const scroller = scrollerRef.current
        ?? stack.closest('[data-conversation-content]')?.querySelector<HTMLElement>('[data-conversation-scroll]')
        ?? null
      if (scroller !== null) observer.observe(scroller)
    }
    return () => {
      observer?.disconnect()
      stack.removeEventListener('animationend', onEnd)
      stack.removeEventListener('animationcancel', onEnd)
      finish()
    }
  }, [effectiveHero, sessionId])

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked workspace (pending) → its title;
  //   2. a just-picked or landed no-directory session → "No workspace folder"
  //      (membership + scratch cwd, never the scratch directory's basename);
  //   3. cold start, no session yet → placeholder ("Choose workspace");
  //   4. the blank session's workspace is in the list → its title;
  //   5. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   6. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  const noDirectoryTitle = pendingNoDirectory || noDirectorySession ? t('hero.noDirectory') : undefined
  // A title still automatic reads in the reader's language, matching the
  // sidebar row the same Workspace has there.
  const storedChipTitle = pendingWorkspaceTitle
    ?? noDirectoryTitle
    ?? (sessionId === undefined
      ? undefined
      : sessionWorkspaceTitle
        ?? (cloudSession && cwd !== undefined && cwd !== ''
          ? workspaceLabel(cwd)
          : (workspacesPhase === 'ready' || cwd === undefined || cwd === ''
            ? undefined
            : workspaceLabel(cwd))))
  const chipTitle = storedChipTitle === undefined
    ? undefined
    : workspaceDisplayTitle(storedChipTitle, t('workspace.defaultName'))

  const handleOpenWorkspacePicker = useCallback(() => {
    setPickerOpen(true)
  }, [])
  const toggleWorkspacePicker = useCallback((): void => { setPickerOpen(open => !open) }, [])

  // Building the row eagerly would still fire the workspace-picker slot for a
  // presentation-owned session, so the JSX only exists while the hero shows.
  const heroWorkspaceRow = !effectiveHero ? null : (
    <div className={css.heroWorkspaceRow} data-composer-flow="">
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        menuOpen={pickerOpen}
        onClick={toggleWorkspacePicker}
        t={t}
      />
      {renderSlot('conversation.hero.workspace', {
        open: pickerOpen,
        anchorRef: pickerAnchor,
        selectedId: pendingWorkspaceId ?? sessionWorkspaceId,
        noDirectorySelected: pendingWorkspaceId === undefined && (pendingNoDirectory || noDirectorySession),
        onPick: (workspaceId) => {
          setPickerOpen(false)
          setPendingNoDirectory(false)
          setPendingWorkspaceId(workspaceId)
          void props.onWorkspaceSelected(workspaceId, moveDraft).catch(() => {
            setPendingWorkspaceId(current => current === workspaceId ? undefined : current)
          })
        },
        onPickNoDirectory: () => {
          setPickerOpen(false)
          setPendingWorkspaceId(undefined)
          setPendingNoDirectory(true)
          void selectNoDirectory().catch(() => { setPendingNoDirectory(false) })
        },
        onClose: () => { setPickerOpen(false) },
      })}
      <div className={css.heroOptions}>
        {renderSlot('conversation.hero.options', {
          openWithDraft,
          onOpenWorkspacePicker: handleOpenWorkspacePicker,
        })}
      </div>
      {renderSlot('conversation.hero.agentPreset', {})}
    </div>
  )

  // The placeholder chip ("Choose workspace") and the Workspace-trigger input travel
  // together: no workspace picked yet (cold start, no session at all), or a
  // blank session whose workspace vanished (deleted from the sidebar). The
  // bar is ONE session-maybe slot rendered unconditionally — inert is a prop,
  // not a different tree, so the textarea DOM survives the transition.
  const inert = sessionId === undefined || (effectiveHero && chipTitle === undefined)
  const handleExpandCollapsed = useCallback(() => {
    const top = scrollerRef.current?.scrollTop ?? 0
    setCollapseState(pinComposerExpanded(top))
  }, [])

  // A raised block is the same inert posture with the blocker's own reason:
  // one disabled textarea, never a second tree. The no-workspace state wins
  // when both hold — picking a workspace is the earlier prerequisite.
  const blocked = !inert && composerBlock !== undefined
  const inputBar = renderSlot('conversation.composer.bar', {
    variant: effectiveHero ? 'hero' : 'composer',
    occurrence: props.variant,
    collapsed: effectiveCollapsed,
    onExpandCollapsed: handleExpandCollapsed,
    openWithDraft,
    onOpenWorkspacePicker: handleOpenWorkspacePicker,
    ...(inert
      ? {
        disabled: true,
        placeholder: t('placeholder.workspace'),
        workspacePickerOpen: pickerOpen,
        onRequestWorkspace: handleOpenWorkspacePicker,
      }
      : blocked
        // `blocked`, not `disabled`: the bar refuses input either way, but a
        // block keeps the model seat live because choosing a model is how the
        // user clears it.
        ? { blocked: composerBlock, placeholder: composerBlock.reason }
        : effectiveHero ? { placeholder: t('placeholder.hero') } : {}),
  })

  const composerBar = (
    <div ref={stackRef} className={clsx(css.composerStack, effectiveHero && css.composerHero)}>
      {effectiveHero && <HeroShell t={t} renderSlot={renderSlot} headline={props.headline} />}
      {heroWorkspaceRow}
      <ComposerInputDock session={session} useInput={useInput} renderSlot={renderSlot} />
      {inputBar}
    </div>
  )

  const composer = renderSlotChain(
    'conversation.composer',
    { sessionId, session, pendingInteraction },
    { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true },
  )

  // The viewport anchor wraps the whole chain output: overlay:true keeps
  // the hidden fallback and elected takeover as siblings in the same seat.
  const composerSeat = (
    <div
      ref={seatResizeRef}
      className={css.composerSeat}
      data-composer-seat=""
      data-conversation-region="composer"
      data-composer-collapsed={effectiveCollapsed ? '' : undefined}
    >
      {composer}
    </div>
  )

  return (
    <ConversationBody sessionId={sessionId} variant={props.variant} phase={effectivePhase} WidthControls={WidthControls}>
      {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted. */}
      {renderSlot('conversation.hero.frame', { hero: effectiveHero && props.variant !== 'embedded' }, {
        children: (
          <>
            <div ref={scrollerRef} style={initialSeat} className={css.scrollBody} data-conversation-scroll="">
              {presentationOwned && shellPhase === 'blank' && (
                <div className={css.viewArea} data-plugin-session-canvas="" aria-hidden="true" />
              )}
              {sessionId === undefined ? null : <Views />}
            </div>
            {composerSeat}
          </>
        ),
      })}
    </ConversationBody>
  )
}
