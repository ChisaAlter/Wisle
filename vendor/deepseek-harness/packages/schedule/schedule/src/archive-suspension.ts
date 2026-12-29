/** Suspension of Host tasks whose target Session is archived, derived from the Workspace archive set. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScheduleTask } from './storage.ts'

/** Whether one task is suspended by the archive set that its predicate captured. */
export type SuspensionPredicate = (task: ScheduleTask) => boolean

/**
 * Read the current archive set once and build the suspension predicate for a scan.
 *
 * The task row keeps `active`, so the durable archive set is the only record that a task is suspended: archiving and
 * suspending are one write, and a stored `paused` always means that a person or an Agent paused the task. A `new`
 * target names no Session and is never suspended.
 * @param ctx - Host context; without a Workspace registry no Session is archived.
 * @returns Predicate over the archive set as of this call.
 */
export function suspensionPredicate(ctx: Context): SuspensionPredicate {
  const archived: ReadonlySet<SessionId> = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds)
  return task => task.status === 'active' && task.target.kind !== 'new' && archived.has(task.target.sessionId)
}
