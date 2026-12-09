/** Resident conversation navigation and Session-specific header content. */
import clsx from 'clsx'
import type { ShellModeSnapshot, UseShellMode } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ConversationHeaderProps } from '../contract/slots.ts'
import css from './ConversationRoot.module.css'

const FALLBACK_SHELL_MODE: ShellModeSnapshot = { mode: 'classic', capable: false, desktopTabs: false }
const useShellModeFallback: UseShellMode = selector => selector(FALLBACK_SHELL_MODE)

/**
 * Keeps global navigation available before a Session exists.
 * @param props - Optional Session sources and authorized header slots.
 * @returns The persistent header with any selected Session's title and views.
 */
export function ConversationHeader({
  sessionId, useSession, useConversation, useShellMode, renderSlot,
}: ConversationHeaderProps) {
  const hasSession = useSession(s => s !== undefined)
  const sessionBlank = useSession(s => s.blank)
  const awaitingFirstTurn = useSession(s => s.awaitingFirstTurn)
  const running = useSession(s => s.running)
  const promptAttempted = useSession(s => s.promptAttempted)
  const hasConversation = useConversation(c => c !== undefined)
  const hasActiveTargets = useConversation(c => c.activeTargets.size > 0)
  const desktopTabs = (useShellMode ?? useShellModeFallback)(s => s.desktopTabs)

  const phaseIsBlank = !hasSession || !hasConversation
    ? true
    : !(hasActiveTargets || (!sessionBlank && !awaitingFirstTurn) || running) && !promptAttempted
  const blank = !hasSession || !hasConversation || (sessionBlank === true && phaseIsBlank)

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
