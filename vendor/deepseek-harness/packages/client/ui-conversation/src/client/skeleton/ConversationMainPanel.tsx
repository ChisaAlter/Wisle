import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type { ConversationSlotProps } from '../contract/slots.ts'
import type { ConversationPhase } from '../contract/snapshot.ts'
import { ConversationWidthControls } from './ConversationWidthControls.tsx'
import css from './ConversationRoot.module.css'

const CONTENT_SLOTS = { widthControls: ConversationWidthControls }

/**
 * Render the existing main Conversation frame around the extracted content.
 * Subscribes only to primitive phase-relevant slices so streaming transcript deltas
 * do not re-render the outer frame.
 * @param props - the original `main.conversation` Slot props.
 * @returns the unchanged root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const { sessionId, useSession, useSessions, useConversation, renderSlot, renderFactorySlot, openWorkspace } = props
  const state = useSession(s => ({
    active: (!s.blank && !s.awaitingFirstTurn) || s.running,
    prompted: s.promptAttempted, openState: s.openState,
  }), shallowEqual)
  const hasActiveTargets = useConversation(c => c.activeTargets.size > 0)
  const openState = state?.openState
  const shellPhase: ConversationPhase = state === undefined || hasActiveTargets === undefined
    ? 'blank'
    : hasActiveTargets || state.active ? 'active' : state.prompted ? 'engaging' : 'blank'

  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)
  const presentationOwned = useSessions(
    s => sessionId === undefined ? undefined : s.byId[sessionId]?.presentation,
  ) !== undefined

  // While a session is still replaying (loading + blank) the hero/docked
  // choice is unknowable — render the composer hidden instead of flashing
  // the centered hero and snapping to the docked bar (or vice versa).
  const settling = sessionId !== undefined && !presentationOwned && (
    (shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true)
  )
  const hero = sessionId === undefined
    || (!presentationOwned && shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'

  return (
    <div className={css.root} data-phase={phase} data-dsh-chat>
      {renderSlot('conversation.header', {})}
      {renderFactorySlot('conversation.content', {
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
