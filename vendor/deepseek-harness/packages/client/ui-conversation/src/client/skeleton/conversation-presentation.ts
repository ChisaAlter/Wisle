/**
 * Single derived presentation model for the Conversation surface.
 * Replaces duplicated `shellPhase` / `hero` / `settling` / `blank` calculations
 * across ConversationMainPanel, ConversationHeader, and ConversationContent.
 */
import type { SessionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConversationPhase } from '../contract/snapshot.ts'

/** Minimal session slice needed to derive the surface presentation posture. */
export interface PresentationSessionSlice {
  readonly blank: boolean
  readonly awaitingFirstTurn: boolean
  readonly running: boolean
  readonly promptAttempted: boolean
  readonly openState: SessionSnapshot['openState']
}

/** Inputs for deriving the Conversation surface presentation state. */
export interface ConversationPresentationInput {
  readonly sessionId: SessionId | undefined
  readonly session: PresentationSessionSlice | undefined
  readonly sendingFirstPrompt?: boolean
  readonly hasActiveTargets: boolean | undefined
  readonly summaryBlank: boolean | undefined
  readonly presentationOwned: boolean
  readonly variant?: 'main' | 'embedded'
}

/** Single canonical presentation posture shared by header, frame, and content. */
export interface ConversationPresentation {
  /** Lifecycle phase of the underlying conversation transcript. */
  readonly conversationPhase: ConversationPhase
  /** True while a non-blank session is still loading its initial transcript. */
  readonly settling: boolean
  /** True when the blank-session centered Hero should be displayed. */
  readonly hero: boolean
  /** Visual phase attribute published to `[data-phase]` / `[data-content-phase]`. */
  readonly phase: 'settling' | 'hero' | 'active'
  /** True when session header chrome (title/tabs/actions) should stay hidden. */
  readonly blankChrome: boolean
  /** True when a plugin owns this session's presentation canvas. */
  readonly presentationOwned: boolean
}

/**
 * Derive the unified Conversation surface presentation state from primitive
 * session, conversation, and summary slices.
 */
export function deriveConversationPresentation(
  input: ConversationPresentationInput,
): ConversationPresentation {
  const {
    sessionId,
    session,
    hasActiveTargets,
    summaryBlank,
    presentationOwned,
    variant = 'main',
  } = input

  const sessionActive = session !== undefined
    && ((!session.blank && !session.awaitingFirstTurn) || session.running)

  const phaseOfTranscript: ConversationPhase =
    session === undefined || hasActiveTargets === undefined
      ? 'blank'
      : hasActiveTargets || sessionActive
        ? 'active'
        : session.promptAttempted
          ? 'engaging'
          : 'blank'

  const settling = sessionId !== undefined
    && !presentationOwned
    && phaseOfTranscript === 'blank'
    && session?.openState === 'loading'
    && summaryBlank !== true

  // The running update can precede the receipt. Keep the centered draft and
  // blank header together until the editor clears and the dock has its final height.
  const sendingFirstPrompt = input.sendingFirstPrompt === true
  const rawHero = sessionId === undefined
    || (!presentationOwned
      && (phaseOfTranscript === 'blank' || sendingFirstPrompt)
      && (session?.openState === 'open' || summaryBlank === true))

  const hero = variant === 'embedded' && presentationOwned ? false : rawHero
  const phase: ConversationPresentation['phase'] = settling
    ? 'settling'
    : hero
      ? 'hero'
      : 'active'

  const blankChrome = !presentationOwned && (
    session === undefined
    || sendingFirstPrompt
    || hasActiveTargets === undefined
    || (session.blank && !session.running && !session.promptAttempted && !hasActiveTargets)
  )

  return {
    conversationPhase: phaseOfTranscript,
    settling,
    hero,
    phase,
    blankChrome,
    presentationOwned,
  }
}

/** Resolve whether a SessionSummary belongs to a remote/cloud execution target without inspecting ID prefixes. */
export function isCloudSessionSummary(
  summary: Pick<SessionSummary, 'backend' | 'target'> | undefined,
): boolean {
  if (summary === undefined) return false
  const kind = summary.target?.kind
  if (kind !== undefined) return kind !== 'local'
  return summary.backend === 'cloud'
}
