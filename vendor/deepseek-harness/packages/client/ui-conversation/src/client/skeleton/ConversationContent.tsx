import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ConversationContentProps, ConversationViewsProps, InputZone } from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import {
  canCollapseComposer, INITIAL_COMPOSER_COLLAPSE_STATE, isComposerCollapsed,
  pinComposerExpanded, reduceComposerScroll,
  type ComposerCollapseGuards, type ComposerScrollSample,
} from './composer-scroll-collapse.ts'
import css from './ConversationRoot.module.css'

/** Quiet time before the seat's inherited size properties are rewritten; a dock animation resizes it every frame. */
const SIZE_SETTLE_MS = 120
/** Longest a continuous resize (a window drag) waits for those properties. */
const SIZE_SETTLE_MAX_MS = 400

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
  const [body, setBody] = useState<HTMLDivElement | null>(null)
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
  const expandedReserveRef = useRef(0)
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
    const scroller = scrollerRef.current
    prevScrollTopRef.current = scroller?.scrollTop ?? 0
    prevScrollHeightRef.current = scroller?.scrollHeight ?? 0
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

  useLayoutEffect(() => {
    const seat = seatRef.current
    const scroller = scrollerRef.current
    if (seat === null || scroller === null) return
    const height = seat.offsetHeight
    const next = `${height}px`
    if (scroller.style.getPropertyValue('--dsh-composer-live-height') !== next) {
      scroller.style.setProperty('--dsh-composer-live-height', next)
    }
    if (effectiveCollapsed) return
    expandedReserveRef.current = height
    if (scroller.style.getPropertyValue('--dsh-composer-reserve') !== next) {
      scroller.style.setProperty('--dsh-composer-reserve', next)
    }
  }, [effectiveCollapsed, effectivePhase])

  // Publishes the live measurements the scroll body and floating View chrome
  // read: the seat's height as --dsh-composer-reserve keeps footer space
  // at the bottom of the transcript (outside ChatView's flow), and the
  // scrollport's width goes on the body as --dsh-conversation-viewport-width
  // so the end reserve's lengths derive from it for the scrollport and width
  // handles alike. The phone layout also reads the inherited
  // --dsh-composer-height and --dsh-conversation-viewport-height (the
  // remaining scrollport); on desktop their only consumers (the turn rail and
  // the trajectory ledger) measure themselves, because one write of an
  // 15 ms per 1000 elements) each time the footer changes size. Callback ref,
  // not an effect; stable identity prevents observer churn while the first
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
    prevScrollTopRef.current = scroller.scrollTop
    prevScrollHeightRef.current = scroller.scrollHeight
    const content = scroller.closest<HTMLElement>('[data-conversation-content]')
    let width: number | undefined
    let prevBorderWidth = scroller.offsetWidth
    let prevEndInset = Number.parseFloat(getComputedStyle(scroller).paddingInlineEnd) || 0
    const activeFlips: Animation[] = []
    const cancelFlips = () => {
      for (const anim of activeFlips) {
        anim.cancel()
      }
      activeFlips.length = 0
    }
    const animateEndReserveFlip = () => {
      const nextBorderWidth = scroller.offsetWidth
      const nextEndInset = Number.parseFloat(getComputedStyle(scroller).paddingInlineEnd) || 0
      const deltaInset = nextEndInset - prevEndInset
      const sameOuterWidth = nextBorderWidth === prevBorderWidth
      prevBorderWidth = nextBorderWidth
      prevEndInset = nextEndInset
      if (!sameOuterWidth || Math.abs(deltaInset) < 1) return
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
    // The reserve is registered and non-inherited, so writing it every frame
    // while a dock animates restyles only the scroll body. Each inherited write
    // restyles the whole transcript, so those wait until the size settles.
    // Writes run in the next frame's animation callbacks: resizing the scroller
    // inside this observer's callback leaves its notification undelivered (a
    // loop error) and lands a frame late anyway.
    const writeReserve = (height: number) => {
      const next = `${height}px`
      if (scroller.style.getPropertyValue('--dsh-composer-reserve') !== next) {
        scroller.style.setProperty('--dsh-composer-reserve', next)
      }
    }
    const writeLiveHeight = (height: number) => {
      const next = `${height}px`
      if (scroller.style.getPropertyValue('--dsh-composer-live-height') !== next) {
        scroller.style.setProperty('--dsh-composer-live-height', next)
      }
    }
    const publishReserve = () => {
      const liveHeight = seat.offsetHeight
      writeLiveHeight(liveHeight)
      // Keep the expanded reserve frozen while collapsed so padding-bottom
      // never shrinks and clamps scrollTop into an expand/collapse loop.
      if (!collapsedRef.current) {
        expandedReserveRef.current = liveHeight
        writeReserve(liveHeight)
      } else if (expandedReserveRef.current === 0) {
        writeReserve(liveHeight)
      }
    }
    // The body is an ancestor of the whole transcript: write its non-inherited
    // viewport width only when the width changes, not on every height report.
    const publishViewportWidth = () => {
      if (content === null || scroller.clientWidth === width) return
      width = scroller.clientWidth
      const next = `${width}px`
      if (content.style.getPropertyValue('--dsh-conversation-viewport-width') !== next) {
        content.style.setProperty('--dsh-conversation-viewport-width', next)
      }
    }
    const publishSettled = () => {
      if (scroller.closest('[data-phone]') === null) return
      const composerH = `${seat.offsetHeight}px`
      const viewportH = `${scroller.clientHeight}px`
      if (scroller.style.getPropertyValue('--dsh-composer-height') !== composerH) {
        scroller.style.setProperty('--dsh-composer-height', composerH)
      }
      if (scroller.style.getPropertyValue('--dsh-conversation-viewport-height') !== viewportH) {
        scroller.style.setProperty('--dsh-conversation-viewport-height', viewportH)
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
    let settle: ReturnType<typeof setTimeout> | undefined
    let settleSince = 0
    const observer = new ResizeObserver((entries) => {
      const seatChanged = entries.length === 0 || entries.some(entry => entry.target === seat)
      if (seatChanged && frame === 0) {
        frame = requestAnimationFrame(() => { frame = 0; publishReserve() })
      }
      if (collapsedRef.current) {
        const domGuards = readDomGuards()
        if (domGuards.hasOverlay || domGuards.hasOpenPopover) {
          setCollapseState(prev => (prev.mode === 'collapsed' ? INITIAL_COMPOSER_COLLAPSE_STATE : prev))
        }
      }
      publishViewportWidth()
      animateEndReserveFlip()
      if (scroller.closest('[data-phone]') === null) return
      const now = performance.now()
      if (settle === undefined) settleSince = now
      clearTimeout(settle)
      settle = setTimeout(() => {
        settle = undefined
        publishSettled()
      }, now - settleSince >= SIZE_SETTLE_MAX_MS ? 0 : SIZE_SETTLE_MS)
    })
    observer.observe(seat)
    // Observe content-box so both viewport resizes (clientWidth) and end-reserve
    // padding changes (paddingInlineEnd FLIP) notify without a second observer.
    observer.observe(scroller, { box: 'content-box' })
    publishReserve()
    publishViewportWidth()
    publishSettled()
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
      observer.disconnect()
      cancelFlips()
      cancelAnimationFrame(frame)
      cancelAnimationFrame(scrollFrame)
      clearTimeout(settle)
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('scrollend', onScrollEnd)
      seat.removeEventListener('wheel', onWheel)
      scroller.style.removeProperty('--dsh-composer-live-height')
      if (scrollerRef.current === scroller) scrollerRef.current = null
      if (seatRef.current === seat) seatRef.current = null
    }
  }, [])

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

  // Building the row eagerly would still fire the workspace-picker slot for a
  // presentation-owned session, so the JSX only exists while the hero shows.
  const heroWorkspaceRow = !effectiveHero ? null : (
    <div className={css.heroWorkspaceRow} data-composer-flow="">
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        menuOpen={pickerOpen}
        onClick={() => { setPickerOpen(open => !open) }}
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
    <div
      ref={setBody}
      className={clsx(css.body, props.variant === 'embedded' && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={effectivePhase}
    >
      {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted. */}
      {renderSlot('conversation.hero.frame', { hero: effectiveHero && props.variant !== 'embedded' }, {
        children: (
          <>
            <div ref={scrollerRef} className={css.scrollBody} data-conversation-scroll="">
              {presentationOwned && shellPhase === 'blank' && (
                <div className={css.viewArea} data-plugin-session-canvas="" aria-hidden="true" />
              )}
              {sessionId === undefined ? null : <Views />}
            </div>
            {composerSeat}
          </>
        ),
      })}
      <WidthControls container={body} phase={effectivePhase} />
    </div>
  )
}
