/**
 * The directory one Session works in, as the Client knows it: the projected
 * `workingDirectory`. Pure reads with type-only imports, so client plugins
 * inline this module instead of requesting a module-table row this package
 * does not publish.
 * @module @deepseek-ai/dsh-api-session-controller/client/directories
 */
import type { SessionId, SessionOrigin } from '@deepseek-ai/dsh-session/types'
import type { SessionPresentation } from '../../types.ts'
import type { ISessions } from '../contract/sessions.ts'
import type { SessionListState } from './service.ts'

/** A projected string value by key, from a values object whose keys the Client compilation does not declare. */
function projectedString(values: object | undefined, key: string): string | undefined {
  if (values === undefined) return undefined
  const value: unknown = Reflect.get(values, key)
  return typeof value === 'string' ? value : undefined
}

/**
 * Select a Session's directory from a list snapshot, for `useSessions` selectors. File views, address
 * bases, and relative paths all use it; the header directory stays the original project.
 * @param state - the sessions list snapshot.
 * @param sessionId - the Session whose directory is selected.
 * @returns the projected `workingDirectory`, else the header directory, else undefined for an unknown row.
 */
export function selectSessionDirectory(state: SessionListState, sessionId: SessionId): string | undefined {
  return projectedString(state.projectionsBySession[sessionId]?.values, 'workingDirectory')
    ?? projectedString(state.byId[sessionId]?.projectionValues, 'workingDirectory')
    ?? state.byId[sessionId]?.cwd
}

/**
 * Read a Session's directory at gesture time: the connected Session's projection face first, then the list snapshot.
 * @param sessions - the sessions service.
 * @param sessionId - the Session whose directory is read.
 * @returns the directory, or undefined when unknown.
 */
export function sessionDirectory(sessions: ISessions, sessionId: SessionId): string | undefined {
  const live: unknown = sessions.binding(sessionId)?.session.projections.faceOf('workingDirectory').getSnapshot()
  return (typeof live === 'string' ? live : undefined) ?? selectSessionDirectory(sessions.list.getSnapshot(), sessionId)
}

/** User file navigation preserves the separate execution cwd and grants no path authority. */
export function sessionWorkingDirectory(summary: { readonly cwd?: string | undefined; readonly presentation?: SessionPresentation | undefined } | undefined): string | undefined {
  return summary?.presentation?.workingDirectory || summary?.cwd || undefined
}

/**
 * Whether a presentation owner belongs to a multi-project Whale/Bot teammate
 * rather than a single-project workspace.
 */
export function isWhaleBotPresentationOwner(owner: string | undefined): boolean {
  return typeof owner === 'string'
    && (owner.startsWith('dsh-bots:') || owner.startsWith('dsh-whale:') || owner === 'dsh-whale')
}

interface SessionTitlebarDirectoryRow {
  readonly cwd?: string | undefined
  readonly origin?: SessionOrigin | undefined
  readonly parentId?: string | undefined
  readonly parentSessionId?: string | undefined
  readonly presentation?: SessionPresentation | undefined
}

/**
 * Whether a Session (or its root ancestor for a subagent) represents a single-project
 * workspace that should surface titlebar Git and folder-opener controls.
 * Whale/Bot sessions span multiple projects and plugin presentations without an
 * explicit `workingDirectory` only use an internal runtime cwd.
 */
export function sessionAllowsTitlebarWorkspaceControls(
  summary: SessionTitlebarDirectoryRow | undefined,
  byId?: Readonly<Record<string, SessionTitlebarDirectoryRow | undefined>>,
): boolean {
  if (summary === undefined) return false
  const seen = new Set<SessionTitlebarDirectoryRow>()
  let cursor: SessionTitlebarDirectoryRow | undefined = summary
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    const presentation = cursor.presentation
    if (presentation !== undefined) {
      if (isWhaleBotPresentationOwner(presentation.owner)) return false
      return typeof presentation.workingDirectory === 'string' && presentation.workingDirectory.length > 0
    }
    const parentId: string | undefined = cursor.parentId ?? cursor.parentSessionId
    if (cursor.origin !== 'subagent' || parentId === undefined || byId === undefined) break
    cursor = byId[parentId]
  }
  return true
}

/**
 * Working directory for titlebar workspace controls (Git and folder opener).
 * Returns undefined for multi-project Whale/Bot sessions and plugin sessions
 * without an explicit `presentation.workingDirectory`.
 */
export function sessionTitlebarWorkingDirectory(
  summary: SessionTitlebarDirectoryRow | undefined,
  byId?: Readonly<Record<string, SessionTitlebarDirectoryRow | undefined>>,
): string | undefined {
  if (!sessionAllowsTitlebarWorkspaceControls(summary, byId)) return undefined
  return sessionWorkingDirectory(summary)
}
