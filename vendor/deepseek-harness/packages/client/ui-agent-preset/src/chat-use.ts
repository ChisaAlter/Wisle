/** Recognize Chat use from the current Agent without enumerating stored Sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'

/**
 * Observe built-in Chat candidates and the first use of imported history.
 * The caller verifies a Chat candidate is the built-in declaration before writing the preference.
 * @param ctx Scope that owns the listeners.
 * @param onUse Called with `'chat'` for a Chat candidate or `'imported'` for an unrecorded imported Session.
 */
export function observeChatUse(ctx: Context, onUse: (kind: 'chat' | 'imported') => void): void {
  ctx.inject(['agents', 'agentPresets'], (scope) => {
    const looksImported = (session: Session): boolean => {
      return scope.agentPresets.presetForSession(session) === null
        && scope.agents.turnBoundaryOf(session).lastTurn > 0
        && session.requestHeader() === undefined
    }
    scope.on('agent/created', ({ agent, source }) => {
      if (scope.agentPresets.presetForSession(agent.session) === 'chat') onUse('chat')
      else if (source === 'resume' && looksImported(agent.session)) onUse('imported')
    })
    scope.on('agent-preset/selected', (sessionId, id) => {
      if (id !== 'chat') return
      const agent = scope.agents.get(sessionId)
      if (agent !== undefined && scope.agentPresets.presetForSession(agent.session) === 'chat') onUse('chat')
    })
  })
}
