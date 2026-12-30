import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Storage shared by the mounted tab strip and background workspace migrations. */
export const SESSION_TABS_KEY = 'dsh.desktop.sessionTabs.v1'

/**
 * Replace a tab at its original position, dropping any other copy of either ID.
 * @returns The updated strip, or undefined if the source tab is absent or unchanged.
 */
export function replaceTabId(ids: readonly SessionId[], fromId: SessionId, toId: SessionId): SessionId[] | undefined {
  if (fromId === toId) return undefined
  const next: SessionId[] = []
  let replaced = false
  for (const id of ids) {
    if (id === fromId) {
      if (!replaced) next.push(toId)
      replaced = true
    } else if (id !== toId) {
      next.push(id)
    }
  }
  return replaced ? next : undefined
}
