import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

interface Provenance {
  readonly target?: { readonly kind?: string } | undefined
  readonly shareSource?: string | undefined
}

/** Source-only operations follow explicit provenance and legacy peer handles, never all cloud ids. */
export function isLivePeerEntity(id: string, meta?: Provenance): boolean {
  return meta?.target?.kind === 'peer-device' || meta?.shareSource === 'live-peer' || id.startsWith('peer:')
}

// Workspace snapshots are immutable. Index each snapshot once for search, archive and batch actions.
const peerMembers = new WeakMap<readonly WorkspaceView[], Set<SessionId>>()

/** Archived and partially loaded summaries can lack provenance while their owning Workspace has it. */
export function isLivePeerSession(id: SessionId, summary: Provenance | undefined, items: readonly WorkspaceView[]): boolean {
  if (isLivePeerEntity(id, summary)) return true
  let members = peerMembers.get(items)
  if (members === undefined) {
    members = new Set()
    for (const item of items) {
      if (!isLivePeerEntity(item.workspaceId, item)) continue
      for (const member of item.sessionIds) members.add(member)
    }
    peerMembers.set(items, members)
  }
  return members.has(id)
}
