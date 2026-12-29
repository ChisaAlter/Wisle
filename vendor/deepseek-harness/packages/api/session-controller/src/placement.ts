/** Admission to the optional daemon-owned Session placement lease. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** A detached, transferring or remotely active Session cannot accept local changes. */
export function assertSessionWritable(ctx: Context, sessionId: SessionId, action: string): void {
  type PlacementGuard = {
    readonly assertWritable?: (req: { readonly entityKind: 'session'; readonly entityId: string; readonly action: string }) => void
    readonly isWritable?: (req: { readonly entityKind: 'session'; readonly entityId: string; readonly action: string }) => { readonly ok: boolean; readonly reason?: string } | boolean
  }
  const placement = (ctx.get('entityPlacement' as never) as PlacementGuard | undefined)
    ?? (globalThis as { readonly __WISLE_ENTITY_PLACEMENT__?: PlacementGuard }).__WISLE_ENTITY_PLACEMENT__
  if (placement === undefined) return
  const req = { entityKind: 'session' as const, entityId: String(sessionId), action }
  if (typeof placement.assertWritable === 'function') {
    try {
      placement.assertWritable(req)
    } catch (error: unknown) {
      if (error instanceof RemoteError) throw error
      const detail = error instanceof Error ? error.message : String(error)
      throw new RemoteError('session/writer-held', detail || `session "${String(sessionId)}" placement lease is held`, { sessionId })
    }
    return
  }
  if (typeof placement.isWritable === 'function') {
    const verdict = placement.isWritable(req)
    if (verdict === false || (typeof verdict === 'object' && verdict !== null && verdict.ok === false)) {
      const reason = typeof verdict === 'object' && verdict !== null && typeof verdict.reason === 'string'
        ? verdict.reason
        : `session "${String(sessionId)}" placement lease is held`
      throw new RemoteError('session/writer-held', reason, { sessionId })
    }
  }
}

/** Skip held candidates during discovery. Explicit writes still report the lease error. */
export function canReuseSession(ctx: Context, sessionId: SessionId): boolean {
  try {
    assertSessionWritable(ctx, sessionId, 'blankReuse')
    return true
  } catch (error: unknown) {
    if (error instanceof RemoteError && error.code === 'session/writer-held') return false
    throw error
  }
}
