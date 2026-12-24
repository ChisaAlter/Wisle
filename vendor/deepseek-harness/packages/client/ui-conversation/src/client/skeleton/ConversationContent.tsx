import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import clsx from 'clsx'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type {
  ConversationContentProps, ConversationViewsProps, ConversationWidthControlsInputProps, InputZone,
} from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import {
  canCollapseComposer, INITIAL_COMPOSER_COLLAPSE_STATE, isComposerCollapsed,
  pinComposerExpanded, reduceComposerScroll,
  type ComposerCollapseGuards, type ComposerCollapseState, type ComposerScrollSample,
} from './composer-scroll-collapse.ts'
import { deriveConversationPresentation, isCloudSessionSummary } from './conversation-presentation.ts'
import { SurfaceGeometryContext, SurfaceGeometryController } from './surface-geometry.ts'
import {
  SurfaceSessionIdContext, useDynamicMaybeHook, useOptionalObservable,
  useResolvedSurfaceSessionId, useResolvedSurfaceSources,
} from './surface-session.ts'
import css from './ConversationRoot.module.css'

/**
 * Internal zero-DOM scope bridge registered on `conversation.surface.scope` so
 * embedded root-scoped ConversationContent occurrences can observe their
 * enclosing `<SessionProvider>` binding without remounting the surface.
 */
export function ConversationSurfaceScopeBridge({
  sessionId,
  onSession,
}: PropsRuntime<'conversation.surface.scope'>): ReactNode {
  useLayoutEffect(() => {
    onSession(sessionId)
  }, [sessionId, onSession])
  return null
}

const ComposerInputDock = memo(function ComposerInputDock({
  session,
  useInput,
  renderSlot,
}: {
  session: InputZone['session'] | undefined
  useInput: NonNullable<ConversationContentProps['useInput']>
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

function setAttrFlag(el: Element | null | undefined, name: string, present: boolean): void {
  if (el === null || el === undefined) return
  if (present) {
    if (!el.hasAttribute(name)) el.setAttribute(name, '')
  } else if (el.hasAttribute(name)) {
    el.removeAttribute(name)
  }
}

function setComposerEntering(stack: HTMLElement | null, active: boolean): void {
  if (stack === null) return
  const root = stack.closest<HTMLElement>('[data-dsh-chat]')
  if (active) {
    stack.dataset.composerEntering = ''
    setAttrFlag(root, 'data-has-composer-entering', true)
  } else {
    delete stack.dataset.composerEntering
    stack.style.removeProperty('--dsh-composer-enter-offset')
    setAttrFlag(root, 'data-has-composer-entering', false)
  }
}

function isResidentFlowBranch(el: Element): boolean {
  return el.hasAttribute('data-conversation-resident-view')
    || el.hasAttribute('data-chat-flow')
    || el.getAttribute('data-slot') === 'conversation.chat.flow'
}

function hasDirectComposerOverlay(scroller: HTMLElement): boolean {
  let level: Element[] = []
  for (let child = scroller.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (!isResidentFlowBranch(child)) level.push(child)
  }
  // A forwarded view adds a factory anchor outside the session, body and view slots.
  for (let depth = 0; depth < 6 && level.length > 0; depth += 1) {
    const next: Element[] = []
    for (const el of level) {
      if (el.hasAttribute('data-conversation-composer-overlay')) return true
      for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (!isResidentFlowBranch(child)) next.push(child)
      }
    }
    level = next
  }
  return false
}

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', {})
}

function NoConversationWidthControls() {
  return null
}

// Only the width controls need a ref update when the resident body attaches.
// SurfaceGeometryController owns the single ResizeObserver on the body.
function ConversationBody({ sessionId, variant, phase, geometry, WidthControls, children }:
  Pick<ConversationContentProps, 'sessionId' | 'variant' | 'phase'> & {
    geometry: SurfaceGeometryController
    WidthControls: ComponentType<ConversationWidthControlsInputProps>
    children: ReactNode
  }) {
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const attachBody = useCallback((el: HTMLDivElement | null): void => {
    setBody(el)
    geometry.attachBody(el)
  }, [geometry])
  return (
    <div ref={attachBody} className={clsx(css.body, variant === 'embedded' && css.embeddedBody)}
      data-conversation-content="" data-conversation-session={sessionId} data-conversation-variant={variant}
      data-conversation-region="chat" data-content-phase={phase}>
      {children}
      <WidthControls container={body} phase={phase} />
    </div>
  )
}

/**
 * Resident root-scoped Conversation surface body and its occurrence-selected local Components.
 * @param props - Factory input, standard root sources, surface resolver, and Conversation seats.
 * @returns the resident Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId: explicitSessionId, phase, hero,
    useSession: legacyUseSession,
    useSessions,
    useConversation: legacyUseConversation,
    useSessionStatus,
    useWorkspaces,
    useInput: legacyUseInput,
    useComposerBlock: legacyUseComposerBlock,
    surfaceSession,
    renderSlot, renderSlotChain,
    moveDraft: legacyMoveDraft, selectNoDirectory, openWithDraft, t, useFactorySlot,
  } = props

  const [bridgedEmbeddedSessionId, setBridgedEmbeddedSessionId] = useState<SessionId | undefined>(undefined)
  const needsEmbeddedScopeBridge = props.variant === 'embedded'
    && explicitSessionId === undefined
    && legacyUseSession === undefined
    && surfaceSession !== undefined

  const resolvedMainOrExplicitId = useResolvedSurfaceSessionId(
    surfaceSession,
    explicitSessionId,
    props.variant === 'main' && legacyUseSession === undefined && legacyUseConversation === undefined,
  )
  const sessionId = needsEmbeddedScopeBridge ? bridgedEmbeddedSessionId : resolvedMainOrExplicitId
  const resolvedSources = useResolvedSurfaceSources(surfaceSession, sessionId)

  const useSession = useDynamicMaybeHook(resolvedSources?.session, legacyUseSession)
  const useConversation = useDynamicMaybeHook(resolvedSources?.conversation, legacyUseConversation)
  const useInput = useDynamicMaybeHook(resolvedSources?.input, legacyUseInput)

  const session = useSession(snapshot => snapshot)
  const hasActiveTargets = useConversation(snapshot => snapshot.activeTargets.size > 0)
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)
  const presentationOwned = useSessions(s =>
    sessionId !== undefined && s.byId[sessionId]?.presentation !== undefined,
  )
  const presentation = deriveConversationPresentation({
    sessionId,
    session,
    hasActiveTargets,
    summaryBlank,
    presentationOwned,
    variant: props.variant,
  })
  // Respect parent-supplied `hero`/`phase` while ensuring embedded plugin-owned
  // sessions never show the generic welcome hero or workspace gate.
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
  const cloudSession = useSessions(s =>
    sessionId !== undefined && isCloudSessionSummary(s.byId[sessionId]),
  )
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
  const dynamicComposerBlock = useOptionalObservable(resolvedSources?.composerBlock, block => block)
  const legacyComposerBlock = legacyUseComposerBlock(block => block)
  const composerBlock = surfaceSession !== undefined ? dynamicComposerBlock : legacyComposerBlock

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const [pendingNoDirectory, setPendingNoDirectory] = useState(false)
  const pickerAnchor = useRef<HTMLButtonElement>(null)
  // Once Hero chrome has mounted (e.g. initial landing or first blank session),
  // keep HeroShell + heroWorkspaceRow mounted and hide via [hidden] when
  // leaving Hero so switching to/from blank sessions avoids 35-node churn.
  const heroMountedRef = useRef(effectiveHero)
  if (effectiveHero) heroMountedRef.current = true
  const mountHero = heroMountedRef.current
  useEffect(() => {
    if (!effectiveHero) setPickerOpen(false)
  }, [effectiveHero])
  const pendingWorkspaceTitle = useWorkspaces(s =>
    pendingWorkspaceId === undefined ? undefined : s.items.find(workspace => workspace.workspaceId === pendingWorkspaceId)?.title,
  )
  const hasPendingWorkspace = useWorkspaces(s =>
    pendingWorkspaceId !== undefined && s.items.some(workspace => workspace.workspaceId === pendingWorkspaceId),
  )

  const [geometry] = useState(() => new SurfaceGeometryController(props.variant))
  useEffect(() => () => { geometry.dispose() }, [geometry])

  // Collapse belongs to one Session in one phase; a record of another is no longer current.
  const collapseOwner = JSON.stringify([sessionId, effectivePhase, effectiveHero])
  const [collapse, setCollapse] = useState({ owner: collapseOwner, state: INITIAL_COMPOSER_COLLAPSE_STATE })
  const collapseState = collapse.owner === collapseOwner ? collapse.state : INITIAL_COMPOSER_COLLAPSE_STATE
  const collapseOwnerRef = useRef(collapseOwner)
  collapseOwnerRef.current = collapseOwner
  const updateCollapse = useCallback((next: (state: ComposerCollapseState) => ComposerCollapseState): void => {
    const owner = collapseOwnerRef.current
    setCollapse((prev) => {
      const state = prev.owner === owner ? prev.state : INITIAL_COMPOSER_COLLAPSE_STATE
      const updated = next(state)
      return prev.owner === owner && updated.mode === state.mode && updated.pinnedScrollTop === state.pinnedScrollTop
        ? prev : { owner, state: updated }
    })
  }, [])
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const seatRef = useRef<HTMLDivElement | null>(null)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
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
  guardsRef.current = staticGuards

  const expandIfCollapsed = useCallback(() => {
    updateCollapse(prev => (prev.mode === 'collapsed' ? INITIAL_COMPOSER_COLLAPSE_STATE : prev))
  }, [updateCollapse])

  // Keep SurfaceGeometry's presentation mode and collapse guard synced without remounting.
  useLayoutEffect(() => {
    geometry.setPresentationMode(effectivePhase)
  }, [geometry, effectivePhase])

  // Before the seat's next size delivery, which reserves room only for an expanded seat.
  useLayoutEffect(() => {
    geometry.setCollapsed(effectiveCollapsed, expandIfCollapsed)
  }, [geometry, effectiveCollapsed, expandIfCollapsed])

  useLayoutEffect(() => {
    // Reset scroll baselines without reading layout during session switch.
    prevScrollTopRef.current = 0
    prevScrollHeightRef.current = 0
  }, [collapseOwner])

  useEffect(() => {
    if (!canCollapseComposer(staticGuards)) {
      expandIfCollapsed()
    }
  }, [
    staticGuards.activePhase,
    staticGuards.hasPendingInteraction,
    staticGuards.hasMultilineOrAttachment,
    staticGuards.hasEditSession,
    expandIfCollapsed,
  ])

  const attachScroller = useCallback((el: HTMLDivElement | null): void => {
    scrollerRef.current = el
    geometry.attachScroller(el)
  }, [geometry])

  const attachStack = useCallback((el: HTMLDivElement | null): void => {
    stackRef.current = el
    geometry.attachStack(el)
  }, [geometry])

  const seatCleanup = useRef<(() => void) | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatCleanup.current?.()
    seatCleanup.current = null
    seatRef.current = seat
    geometry.attachSeat(seat)
    const scroller = scrollerRef.current
      ?? seat?.closest('[data-conversation-content]')?.querySelector<HTMLDivElement>('[data-conversation-scroll]')
      ?? null
    if (seat === null || scroller === null) return
    scrollerRef.current = scroller
    geometry.attachScroller(scroller)

    let scrollFrame = 0
    const flushScroll = () => {
      scrollFrame = 0
      const flags = geometry.readChromeFlags()
      const guards: ComposerCollapseGuards = {
        ...guardsRef.current,
        hasOverlay: flags.hasOverlay,
        hasOpenPopover: geometry.hasCollapseBlockers(flags.hasOverlay),
      }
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
      updateCollapse(prev => reduceComposerScroll(prev, sample, guards))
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
      cancelAnimationFrame(scrollFrame)
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('scrollend', onScrollEnd)
      seat.removeEventListener('wheel', onWheel)
    }
  }, [geometry])

  // A no-directory task is a Session living in the Host scratch cwd with no
  // Workspace membership. Membership alone is not enough: a blank Session
  // whose Workspace was deleted from the sidebar is also unaccounted, and that
  // one must fall back to "Choose workspace", never unlock the composer.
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

  // Track hero composer starting top only after paint (0 synchronous mount
  // layout reads) and keep it updated when SurfaceGeometry observes resizes.
  const previousComposer = useRef<{ sessionId: typeof sessionId; hero: boolean; top: number | null } | null>(null)
  useLayoutEffect(() => {
    const previous = previousComposer.current
    const stack = stackRef.current
    if (effectiveHero) {
      setComposerEntering(stack, false)
      return
    }
    if (previous?.hero !== true || previous.sessionId !== sessionId || !session?.promptAttempted) {
      previousComposer.current = null
      setComposerEntering(stack, false)
      return
    }
    const card = stack?.querySelector<HTMLElement>('[data-composer-card]')
    if (stack === null || card === undefined || card === null) return
    const top = card.getBoundingClientRect().top
    if (!document.documentElement.hasAttribute('data-dsh-minimal')) {
      const offset = previous.top === null ? 0 : previous.top - top
      stack.style.setProperty('--dsh-composer-enter-offset', `${offset}px`)
      setComposerEntering(stack, true)
    }
    previousComposer.current = { sessionId, hero: false, top }
  }, [effectiveHero, sessionId, session?.promptAttempted])

  useEffect(() => {
    if (!effectiveHero) return
    const stack = stackRef.current
    // Record hero presence synchronously without reading layout; let
    // SurfaceGeometry's post-layout ResizeObserver delivery capture the hero
    // card top so switching to a blank session causes 0 forced reflows.
    previousComposer.current = { sessionId, hero: true, top: null }
    const captureTop = () => {
      const card = stack?.querySelector<HTMLElement>('[data-composer-card]')
      if (card !== null && card !== undefined) {
        previousComposer.current = { sessionId, hero: true, top: card.getBoundingClientRect().top }
      }
    }
    return geometry.onResizeTick(captureTop)
  }, [effectiveHero, sessionId, geometry])

  // Attach animation end/cancel listeners once on the resident composer stack
  // (never re-subscribed on sessionId switches).
  useLayoutEffect(() => {
    const stack = stackRef.current
    if (stack === null) return
    const onEnd = (event: AnimationEvent) => {
      if (event.target === stack) setComposerEntering(stack, false)
    }
    stack.addEventListener('animationend', onEnd)
    stack.addEventListener('animationcancel', onEnd)
    return () => {
      stack.removeEventListener('animationend', onEnd)
      stack.removeEventListener('animationcancel', onEnd)
      setComposerEntering(stack, false)
    }
  }, [])

  // Mirror shallow slot presence markers onto resident roots so CSS rules avoid
  // expensive :has() invalidation sets across the transcript subtree.
  useLayoutEffect(() => {
    const seat = seatRef.current
    const scroller = scrollerRef.current
    if (seat === null && scroller === null) return
    const root = (scroller ?? seat)?.closest<HTMLElement>('[data-dsh-chat]') ?? null

    const syncSeatFlags = (): void => {
      if (seat === null) return
      let composerSlot: Element | null = null
      for (let child = seat.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.getAttribute('data-slot') === 'conversation.composer') {
          composerSlot = child
          break
        }
      }
      const hasTakeover = composerSlot !== null && composerSlot.firstElementChild !== null
      setAttrFlag(seat, 'data-has-composer-takeover', hasTakeover)
      const hasApproval = hasTakeover && composerSlot !== null && composerSlot.querySelector('[data-approval-key]') !== null
      setAttrFlag(seat, 'data-has-approval', hasApproval)
      const overlayHost = seat.querySelector('[data-composer-overlay]')
      const hasTriggerMenu = overlayHost !== null && overlayHost.querySelector('[data-trigger-menu]') !== null
      setAttrFlag(seat, 'data-has-trigger-menu', hasTriggerMenu)
    }

    const syncOverlayFlag = (): void => {
      if (scroller === null) return
      const hasOverlay = hasDirectComposerOverlay(scroller)
      setAttrFlag(scroller, 'data-has-composer-overlay', hasOverlay)
      setAttrFlag(root, 'data-has-composer-overlay', hasOverlay)
    }

    syncSeatFlags()
    syncOverlayFlag()

    if (typeof MutationObserver !== 'function') {
      return () => {
        setAttrFlag(root, 'data-has-composer-overlay', false)
      }
    }

    const observed = new WeakSet<Element>()
    const seatObserver = new MutationObserver(() => {
      attachSeatWatchers()
      syncSeatFlags()
    })
    const attachSeatWatchers = (): void => {
      if (seat === null) return
      if (!observed.has(seat)) {
        observed.add(seat)
        seatObserver.observe(seat, { childList: true })
      }
      for (let child = seat.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.getAttribute('data-slot') === 'conversation.composer' && !observed.has(child)) {
          observed.add(child)
          seatObserver.observe(child, { childList: true, subtree: true })
        }
      }
      const overlayHost = seat.querySelector('[data-composer-overlay]')
      if (overlayHost !== null && !observed.has(overlayHost)) {
        observed.add(overlayHost)
        seatObserver.observe(overlayHost, { childList: true, subtree: true })
      }
    }
    attachSeatWatchers()

    const overlayObserved = new WeakSet<Element>()
    const overlayObserver = new MutationObserver(() => {
      if (scroller !== null) watchNonFlow(scroller)
      syncOverlayFlag()
    })
    const watchNonFlow = (el: Element, depth = 0): void => {
      if (depth > 5 || isResidentFlowBranch(el) || el.hasAttribute('data-conversation-composer-overlay')) return
      if (!overlayObserved.has(el)) {
        overlayObserved.add(el)
        overlayObserver.observe(el, { childList: true })
      }
      for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
        watchNonFlow(child, depth + 1)
      }
    }
    if (scroller !== null) watchNonFlow(scroller)

    return () => {
      seatObserver.disconnect()
      overlayObserver.disconnect()
      setAttrFlag(root, 'data-has-composer-overlay', false)
    }
  }, [])

  const moveDraftForSurface = useCallback((nextId: SessionId): void => {
    surfaceSession?.moveDraft(sessionIdRef.current, nextId)
  }, [surfaceSession])
  const moveDraft = surfaceSession !== undefined ? moveDraftForSurface : legacyMoveDraft

  const handleSelectNoDirectory = useCallback(
    () => (surfaceSession !== undefined ? selectNoDirectory(sessionIdRef.current) : selectNoDirectory()),
    [surfaceSession, selectNoDirectory],
  )

  const handleOpenWithDraft = useCallback(
    (nextId: SessionId) => {
      if (surfaceSession !== undefined) openWithDraft(nextId, sessionIdRef.current)
      else openWithDraft(nextId)
    },
    [surfaceSession, openWithDraft],
  )

  const noDirectoryTitle = pendingNoDirectory || noDirectorySession ? t('hero.noDirectory') : undefined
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

  const heroWorkspaceRow = !mountHero ? null : (
    <div className={css.heroWorkspaceRow} data-composer-flow="">
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        menuOpen={effectiveHero && pickerOpen}
        onClick={toggleWorkspacePicker}
        t={t}
      />
      {renderSlot('conversation.hero.workspace', {
        open: effectiveHero && pickerOpen,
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
          void handleSelectNoDirectory().catch(() => { setPendingNoDirectory(false) })
        },
        onClose: () => { setPickerOpen(false) },
      })}
      <div className={css.heroOptions}>
        {renderSlot('conversation.hero.options', {
          openWithDraft: handleOpenWithDraft,
          onOpenWorkspacePicker: handleOpenWorkspacePicker,
        })}
      </div>
      {renderSlot('conversation.hero.agentPreset', {})}
    </div>
  )

  const inert = sessionId === undefined || (effectiveHero && chipTitle === undefined)
  const handleExpandCollapsed = useCallback(() => {
    const top = scrollerRef.current?.scrollTop ?? 0
    updateCollapse(() => pinComposerExpanded(top))
  }, [updateCollapse])

  const blocked = !inert && composerBlock !== undefined
  const inputBar = renderSlot('conversation.composer.bar', {
    sessionId,
    variant: effectiveHero ? 'hero' : 'composer',
    occurrence: props.variant,
    collapsed: effectiveCollapsed,
    onExpandCollapsed: handleExpandCollapsed,
    openWithDraft: handleOpenWithDraft,
    onOpenWorkspacePicker: handleOpenWorkspacePicker,
    ...(inert
      ? {
        disabled: true,
        placeholder: t('placeholder.workspace'),
        workspacePickerOpen: pickerOpen,
        onRequestWorkspace: handleOpenWorkspacePicker,
      }
      : blocked
        ? { blocked: composerBlock, placeholder: composerBlock.reason }
        : effectiveHero ? { placeholder: t('placeholder.hero') } : {}),
  })

  const composerBar = (
    <div ref={attachStack} className={clsx(css.composerStack, effectiveHero && css.composerHero)}>
      {mountHero && (
        <div className={css.heroChrome} data-hero-chrome="" hidden={!effectiveHero}>
          <HeroShell t={t} renderSlot={renderSlot} headline={props.headline} />
          {heroWorkspaceRow}
        </div>
      )}
      <ComposerInputDock session={session} useInput={useInput} renderSlot={renderSlot} />
      {inputBar}
    </div>
  )

  const composerSeat = (
    <div
      ref={seatResizeRef}
      className={css.composerSeat}
      data-composer-seat=""
      data-conversation-region="composer"
      data-composer-collapsed={effectiveCollapsed ? '' : undefined}
    >
      <div className={css.composerResident} data-composer-resident="">
        {composerBar}
      </div>
      {sessionId === undefined
        ? null
        : renderSlotChain(
          'conversation.composer',
          { sessionId, session, pendingInteraction },
          { fallback: null },
        )}
    </div>
  )

  return (
    <SurfaceSessionIdContext.Provider value={sessionId}>
      <SurfaceGeometryContext.Provider value={geometry}>
        {needsEmbeddedScopeBridge && renderSlot('conversation.surface.scope', { onSession: setBridgedEmbeddedSessionId })}
        <ConversationBody
          sessionId={sessionId}
          variant={props.variant}
          phase={effectivePhase}
          geometry={geometry}
          WidthControls={WidthControls}
        >
          {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted. */}
          {renderSlot('conversation.hero.frame', { hero: effectiveHero && props.variant !== 'embedded' }, {
            children: (
              <>
                <div ref={attachScroller} className={css.scrollBody} data-conversation-scroll="">
                  {presentationOwned && presentation.conversationPhase === 'blank' && (
                    <div className={css.viewArea} data-plugin-session-canvas="" aria-hidden="true" />
                  )}
                  {surfaceSession !== undefined || sessionId !== undefined ? <Views /> : null}
                </div>
                {composerSeat}
              </>
            ),
          })}
        </ConversationBody>
      </SurfaceGeometryContext.Provider>
    </SurfaceSessionIdContext.Provider>
  )
}
