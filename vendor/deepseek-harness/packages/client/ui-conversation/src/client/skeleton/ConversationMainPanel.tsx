import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type { ConversationSlotProps } from '../contract/slots.ts'
import { ConversationWidthControls } from './ConversationWidthControls.tsx'
import { deriveConversationPresentation } from './conversation-presentation.ts'
import {
  useDynamicMaybeHook, useResolvedSurfaceSessionId, useResolvedSurfaceSources,
} from './surface-session.ts'
import css from './ConversationRoot.module.css'

const CONTENT_SLOTS = { widthControls: ConversationWidthControls }

/**
 * Resident root-scoped main Conversation frame around the header and content.
 * Subscribes only to primitive phase-relevant slices so session switches and
 * streaming transcript deltas never remount the outer frame.
 * @param props - `main.conversation` Slot props.
 * @returns the resident root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const {
    sessionId: explicitSessionId,
    useSession: legacyUseSession,
    useSessions,
    useConversation: legacyUseConversation,
    useInput: legacyUseInput,
    surfaceSession,
    renderSlot,
    renderFactorySlot,
    openWorkspace,
  } = props

  const sessionId = useResolvedSurfaceSessionId(
    surfaceSession,
    explicitSessionId,
    legacyUseSession === undefined && legacyUseConversation === undefined,
  )
  const resolvedSources = useResolvedSurfaceSources(surfaceSession, sessionId)
  const useSession = useDynamicMaybeHook(resolvedSources?.session, legacyUseSession)
  const useConversation = useDynamicMaybeHook(resolvedSources?.conversation, legacyUseConversation)
  const useInput = useDynamicMaybeHook(resolvedSources?.input, legacyUseInput)

  const sessionSlice = useSession(s => ({
    blank: s.blank,
    awaitingFirstTurn: s.awaitingFirstTurn,
    running: s.running,
    promptAttempted: s.promptAttempted,
    openState: s.openState,
  }), shallowEqual)
  const hasActiveTargets = useConversation(c => c.activeTargets.size > 0)
  const sendingFirstPrompt = useInput(s => s.sendingFirstPrompt) === true
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)
  const presentationOwned = useSessions(
    s => sessionId === undefined ? undefined : s.byId[sessionId]?.presentation,
  ) !== undefined

  const { phase, hero } = deriveConversationPresentation({
    sessionId,
    session: sessionSlice,
    sendingFirstPrompt,
    hasActiveTargets,
    summaryBlank,
    presentationOwned,
    variant: 'main',
  })

  return (
    <div className={css.root} data-phase={phase} data-dsh-chat>
      {renderSlot('conversation.header', { sessionId })}
      {renderFactorySlot('conversation.content', {
        sessionId,
        variant: 'main',
        phase,
        hero,
        onWorkspaceSelected: openWorkspace,
      }, {
        slots: CONTENT_SLOTS,
      })}
    </div>
  )
}
