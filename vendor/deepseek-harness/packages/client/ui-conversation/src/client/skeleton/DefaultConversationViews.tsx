import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { ConversationFocus } from '../contract/views.ts'
import type { ConversationSessionSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import { FIXED_VIEW_ID } from '../view-pins.ts'
import { resolveActiveView } from '../view-selection.ts'
import { restoredViewRequest } from '../stores.ts'
import {
  useDynamicMaybeHook, useResolvedSurfaceSessionId, useResolvedSurfaceSources, useSurfaceSessionIdContext,
} from './surface-session.ts'
import css from './ConversationRoot.module.css'

const EMPTY_RESIDENT_IDS: readonly string[] = []
const NOOP_RESIDENT_IDS: NonNullable<ConversationSessionSlotProps['useResidentViewIds']> =
  selector => selector(EMPTY_RESIDENT_IDS)

/**
 * Resident root-scoped Conversation view host.
 *
 * Renders root-scoped resident views (e.g. ChatView registered on
 * `conversation.view.resident`) in a permanent React tree position so switching
 * across `Session A -> Session B -> blank -> Session A` causes zero view-shell
 * remounts, while preserving strict session-scoped isolation for `conversation.view`
 * plugins (e.g. Trajectory) and `conversation.session.body` takeovers.
 *
 * @param props - Resident root kit, surface resolver (or legacy per-session hooks), and slot renderers.
 * @returns the resident view area, or null when no resident view exists and the Session is blank.
 */
export function DefaultConversationViews({
  view,
  sessionId: explicitSessionId,
  surfaceSession,
  useSession: legacyUseSession,
  useSessions,
  useConversation: legacyUseConversation,
  useConversationViews,
  useResidentViewIds,
  inputActions: legacyInputActions,
  useStore: legacyUseStore,
  actions: legacyActions,
  renderSlot,
  renderSlotChain,
  bindDraftPersistence: legacyBindDraftPersistence,
  openView: legacyOpenView,
  useInspectCall,
  useInspectRequest,
}: ConversationSessionSlotProps) {
  const contextSessionId = useSurfaceSessionIdContext()
  const resolvedSessionId = useResolvedSurfaceSessionId(
    surfaceSession,
    explicitSessionId ?? contextSessionId ?? undefined,
    explicitSessionId === undefined && contextSessionId === null && legacyUseSession === undefined,
  )
  const resolvedSources = useResolvedSurfaceSources(surfaceSession, resolvedSessionId)

  const useSession = useDynamicMaybeHook(resolvedSources?.session, legacyUseSession)
  const useConversation = useDynamicMaybeHook(resolvedSources?.conversation, legacyUseConversation)
  const useStore = useDynamicMaybeHook(resolvedSources?.conversationStore, legacyUseStore)

  const tabs = useConversationViews(value => value)
  const residentIds = (useResidentViewIds ?? NOOP_RESIDENT_IDS)(value => value)
  const callInspector = useInspectCall(value => value)
  const requestInspector = useInspectRequest(value => value)
  const inspectCall = callInspector === undefined ? undefined : resolvedSources?.inspectCall ?? callInspector
  const inspectRequest = requestInspector === undefined ? undefined : resolvedSources?.inspectRequest ?? requestInspector
  const selectedId = useStore(s => s.view) ?? null
  const viewRequest = useStore(s => restoredViewRequest(s.viewRequest)) ?? null
  const session = useSession(s => s)
  const presentation = useSessions(s =>
    resolvedSessionId === undefined ? undefined : s.byId[resolvedSessionId]?.presentation,
  )
  const managed = presentation?.composer === 'managed'
  const active = resolveActiveView(tabs, managed ? null : selectedId)
  const blank = useConversation(s =>
    session === undefined ? true : conversationPhase(session, s) === 'blank',
  ) === true

  const activeInputActions = resolvedSources?.inputActions ?? legacyInputActions
  const storeActions = resolvedSources?.conversationStore.actions ?? legacyActions
  const bindDraftPersistence = resolvedSources?.bindDraftPersistence ?? legacyBindDraftPersistence
  const openView = resolvedSources?.openView ?? legacyOpenView

  const openViewRef = useRef(openView)
  openViewRef.current = openView
  const stableOpenView = useCallback((nextView: string, focus: ConversationFocus) => {
    openViewRef.current(nextView, focus)
  }, [])

  const completeViewRequestRef = useRef(storeActions?.completeViewRequest)
  completeViewRequestRef.current = storeActions?.completeViewRequest
  const stableCompleteViewRequest = useCallback(() => {
    completeViewRequestRef.current?.()
  }, [])

  const inspectCallRef = useRef(inspectCall)
  inspectCallRef.current = inspectCall
  const invokeInspectCall = useCallback((callId: string) => {
    inspectCallRef.current?.(callId)
  }, [])
  const stableInspectCall = inspectCall === undefined ? undefined : invokeInspectCall

  const inspectRequestRef = useRef(inspectRequest)
  inspectRequestRef.current = inspectRequest
  const invokeInspectRequest = useCallback((turn: number, step: number) => {
    inspectRequestRef.current?.(turn, step)
  }, [])
  const stableInspectRequest = inspectRequest === undefined ? undefined : invokeInspectRequest

  useEffect(() => {
    if (activeInputActions === undefined || storeActions === undefined) return
    const unbindDraftPersistence = bindDraftPersistence(storeActions.setDraft)
    activeInputActions.persistDraft()
    return () => { unbindDraftPersistence() }
    // The Session input owns content before this persistence writer is attached.
  }, [activeInputActions, storeActions, bindDraftPersistence])

  const isBlank = resolvedSessionId === undefined
    || session === undefined
    || (presentation === undefined && session.blank && blank)
  const viewId = view ?? active?.id
  const hasResidentChat = residentIds.includes(FIXED_VIEW_ID)
  const residentChatActive = hasResidentChat && !isBlank && viewId === FIXED_VIEW_ID
  const viewAreaRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const viewArea = viewAreaRef.current
    if (viewArea === null) return
    const scroller = viewArea.closest<HTMLElement>('[data-conversation-scroll]')
    const syncBodyMarkers = (): void => {
      let bodySlot: Element | null = null
      for (let child = viewArea.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.getAttribute('data-slot') === 'conversation.session.body') {
          bodySlot = child
          break
        }
      }
      const hasSessionBody = bodySlot !== null && bodySlot.firstElementChild !== null
      viewArea.toggleAttribute('data-has-session-body', hasSessionBody)
      if (scroller !== null) {
        scroller.toggleAttribute('data-has-chat-flow', residentChatActive && !hasSessionBody)
      }
    }
    syncBodyMarkers()
    if (typeof MutationObserver !== 'function') return () => {
      scroller?.removeAttribute('data-has-chat-flow')
    }
    const observer = new MutationObserver(syncBodyMarkers)
    observer.observe(viewArea, { childList: true })
    for (let child = viewArea.firstElementChild; child !== null; child = child.nextElementSibling) {
      if (child.getAttribute('data-slot') === 'conversation.session.body') {
        observer.observe(child, { childList: true })
      }
    }
    return () => {
      observer.disconnect()
      scroller?.removeAttribute('data-has-chat-flow')
    }
  }, [residentChatActive, isBlank])

  // Without any resident view registered, blank sessions render nothing (preserving legacy DOM contract).
  if (!hasResidentChat && isBlank) return null

  const nonResidentView = !isBlank && viewId !== undefined && !(hasResidentChat && viewId === FIXED_VIEW_ID)
    ? renderSlot('conversation.view', {
      inspectCall,
      inspectRequest,
      viewRequest,
      openView: stableOpenView,
      completeViewRequest: stableCompleteViewRequest,
    }, { only: viewId })
    : null

  return (
    <div
      ref={viewAreaRef}
      className={css.viewArea}
      data-conversation-view-area=""
      data-conversation-view-blank={isBlank ? '' : undefined}
    >
      {hasResidentChat && (
        <div
          className={css.residentView}
          data-conversation-resident-view=""
          hidden={!residentChatActive}
        >
          {renderSlot('conversation.view.resident', {
            sessionId: resolvedSessionId,
            active: residentChatActive,
            inspectCall: stableInspectCall,
            inspectRequest: stableInspectRequest,
            viewRequest: residentChatActive ? viewRequest : null,
            openView: stableOpenView,
            completeViewRequest: stableCompleteViewRequest,
          }, { only: FIXED_VIEW_ID })}
        </div>
      )}
      {!isBlank && resolvedSessionId !== undefined && session !== undefined
        ? renderSlotChain(
          'conversation.session.body',
          { sessionId: resolvedSessionId, session, presentation },
          { fallback: nonResidentView },
        )
        : null}
    </div>
  )
}
