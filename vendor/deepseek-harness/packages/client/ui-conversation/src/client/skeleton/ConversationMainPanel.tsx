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
  const hasSession = useSession(s => s !== undefined)
  const sessionBlank = useSession(s => s.blank)
  const awaitingFirstTurn = useSession(s => s.awaitingFirstTurn)
  const running = useSession(s => s.running)
  const promptAttempted = useSession(s => s.promptAttempted)
  const openState = useSession(s => s.openState)
  const hasConversation = useConversation(c => c !== undefined)
  const hasActiveTargets = useConversation(c => c.activeTargets.size > 0)

  const shellPhase: ConversationPhase = !hasSession || !hasConversation
    ? 'blank'
    : (hasActiveTargets || (!sessionBlank && !awaitingFirstTurn) || running)
      ? 'active'
      : promptAttempted ? 'engaging' : 'blank'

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
