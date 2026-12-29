/** Resident root-scoped conversation navigation and Session-specific header content. */
import clsx from 'clsx'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type { ShellModeSnapshot, UseShellMode } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ConversationHeaderProps } from '../contract/slots.ts'
import { deriveConversationPresentation } from './conversation-presentation.ts'
import {
  useDynamicMaybeHook, useResolvedSurfaceSessionId, useResolvedSurfaceSources,
} from './surface-session.ts'
import css from './ConversationRoot.module.css'

const FALLBACK_SHELL_MODE: ShellModeSnapshot = { mode: 'classic', capable: false, desktopTabs: false }
const useShellModeFallback: UseShellMode = selector => selector(FALLBACK_SHELL_MODE)

/**
 * Keeps global navigation mounted across session switches and before any Session exists.
 * @param props - Optional Session sources, surface resolver, and authorized header slots.
 * @returns The persistent header with any selected Session's title and views.
 */
export function ConversationHeader({
  sessionId: explicitSessionId,
  useSession: legacyUseSession,
  useConversation: legacyUseConversation,
  useInput: legacyUseInput,
  useShellMode,
  surfaceSession,
  renderSlot,
}: ConversationHeaderProps) {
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
  const desktopTabs = (useShellMode ?? useShellModeFallback)(s => s.desktopTabs)
  const { blankChrome: blank } = deriveConversationPresentation({
    sessionId,
    session: sessionSlice,
    sendingFirstPrompt,
    hasActiveTargets,
    summaryBlank: undefined,
    presentationOwned: false,
  })

  return (
    <header
      className={clsx(css.header, blank && css.headerBlank)}
      data-window-drag={desktopTabs ? undefined : ''}
      data-dsh-header
      data-desktop-single-header={desktopTabs ? 'true' : undefined}
    >
      <div className={css.headerLeading} data-conversation-header-leading="">
        {renderSlot('conversation.header.leading', {})}
      </div>
      {sessionId === undefined
        // The empty title row keeps the blank-Session header height, so the
        // Hero centers its input card at the same offset before a Session exists.
        ? <div className={css.titleRow} />
        : renderSlot('conversation.session.header', { hideChrome: blank })}
    </header>
  )
}
