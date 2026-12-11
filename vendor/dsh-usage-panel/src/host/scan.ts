// dsh-usage-panel · fallback scan path (v0.1.0 logic ported to TS).
//
// Used when the sessionProjections / sessionProjectionCache services are
// unavailable: replays every session log through the SAME pure reducer as the
// projection path (single accounting core), using the read snapshot's exact
// inherited prefix. Marker/seedLength fallback is only for legacy snapshots.
import type { SessionRecord } from '@deepseek-ai/dsh-session-query'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
// Type-only imports that load the event-map augmentations for merged types.
import type { SessionTitleEventData } from '@deepseek-ai/dsh-session-title'
import type { LlmRetryEventData } from '@deepseek-ai/dsh-llm-retry'
import type { CompactionId } from '@deepseek-ai/dsh-compaction'
import type { Overview } from '../shared/contract.ts'
import { emptyAggregate, finalizeOverview, mergeSessionValue, rankSessions, type Aggregate, type SessionAgg } from './aggregate.ts'
import { applyEvent, initState, type UsagePanelState } from './projection.ts'
import type { MagpieSource } from './magpie-usage.ts'
import { mapWithConcurrency, SCAN_CONCURRENCY, scanPacer } from './pacing.ts'
import type { HostSessionQuery } from './types.ts'

export interface ScanFallbackDeps {
  sq: HostSessionQuery
  providerNames: Record<string, string>
  logFailure: (message: string) => void
  /** Receive the full ranked session index for the paging endpoints. */
  storeIndex: (sessions: SessionAgg[]) => void
  /** Receive the failed-session ids (repair candidates). */
  storeFailed: (ids: string[]) => void
  /** Optional Magpie gateway ledger (token totals/days/models source). */
  magpie?: MagpieSource | null
  /** Optional pre-listed sessions to avoid redundant `sq.listSessions()` calls. */
  sessions?: readonly SessionRecord[]
}

/** True for events the reducer will count (post-seed usage / retry). */
function isCountedEvent(state: { seedEnd: number | null }, event: SessionEvent): boolean {
  if (state.seedEnd === null || event.seq < state.seedEnd) return false
  switch (event.type) {
    case 'assistant/message':
      return !!event.data.usage
    case 'assistant/chunk':
      return !!event.data.chunk && event.data.chunk.type === 'usage' && !!event.data.chunk.usage
    case 'compaction/summary':
      return !!event.data.usage
    case 'llm/retry':
      return true
    default:
      return false
  }
}

type FallbackSessionOutcome =
  | { kind: 'missing-header' }
  | { kind: 'pending' }
  | { kind: 'empty' }
  | { kind: 'failed'; sessionId: string; error: string }
  | {
      kind: 'ok'
      sessionId: string
      state: UsagePanelState
      title: string | null
      depth: number
      cwd: string | null
      eventsCounted: number
    }

export async function scanFallback(deps: ScanFallbackDeps, now: number): Promise<Overview> {
  const { sq, providerNames, logFailure } = deps
  let a: Aggregate = emptyAggregate()
  const titles = new Map<string, string | null>()
  const failed: string[] = []
  let sessionsTotal = 0
  let sessionsOk = 0
  let sessionsFailed = 0
  let sessionsPending = 0
  let eventsCounted = 0

  let sessions: readonly SessionRecord[] = []
  if (deps.sessions !== undefined) {
    sessions = deps.sessions
  } else {
    try {
      sessions = await sq.listSessions()
    } catch (err) {
      logFailure('listSessions failed: ' + String((err as Error)?.message ?? err))
      return finalizeOverview({
        aggregate: a,
        now,
        mode: 'scan',
        sessionsTotal: 0,
        sessionsOk: 0,
        sessionsFailed: 0,
        sessionsPending: 0,
        eventsCounted: 0,
        titles,
        providerNames,
        magpie: deps.magpie,
      })
    }
  }

  // Cooperative pacing + bounded concurrency: the fallback replays full logs
  // per session, so parallelizing reads up to SCAN_CONCURRENCY speeds up large
  // corpora while yielding periodically so the host event loop stays responsive.
  const pacer = scanPacer((message) => console.log('[dsh-usage-panel]', message))
  let completed = 0
  const outcomes = await mapWithConcurrency<SessionRecord, FallbackSessionOutcome>(
    sessions,
    SCAN_CONCURRENCY,
    async (rec): Promise<FallbackSessionOutcome> => {
      const header = rec && rec.header
      if (!header) {
        completed += 1
        await pacer.beat(completed, sessions.length)
        return { kind: 'missing-header' }
      }
      const sessionId = header.id
      if (!rec.persisted) {
        completed += 1
        await pacer.beat(completed, sessions.length)
        return { kind: 'pending' }
      }
      let snapshot: { events?: SessionEvent[]; inheritedEventCount?: number } | null = null
      try {
        snapshot = await sq.readSession(header.id)
      } catch (err) {
        completed += 1
        await pacer.beat(completed, sessions.length)
        return { kind: 'failed', sessionId, error: String((err as Error)?.message ?? err) }
      }
      const events = snapshot && snapshot.events
      if (!events || !events.length) {
        completed += 1
        await pacer.beat(completed, sessions.length)
        return { kind: 'empty' }
      }

      const seedLength = Number((header as { seedLength?: unknown }).seedLength) || 0
      // Fork boundary, v0.1.0 semantics: seed events occupy seq 1..seedLength.
      // The last session/end-seed marker is authoritative when present; the
      // seedLength-derived boundary covers older logs without a marker; a log
      // with neither counts everything (fresh session).
      let seedEnd = 0
      for (const event of events) {
        if (event.type === 'session/end-seed') seedEnd = event.seq
      }
      if (seedEnd === 0 && seedLength > 0) seedEnd = seedLength + 1
      let state: UsagePanelState = snapshot?.inheritedEventCount !== undefined
        ? initState(header, snapshot.inheritedEventCount)
        : { ...initState(), seedEnd }

      let title: string | null = null
      let sessionEventsCounted = 0
      for (const event of events) {
        if (event.type === 'session/title') {
          title = event.data.title
          // Fall through to the reducer (uninterested → same reference).
        }
        if (isCountedEvent(state, event)) sessionEventsCounted += 1
        state = applyEvent(state, event)
      }
      const depth = Number((header as { delegationDepth?: unknown }).delegationDepth) || 0
      const cwd = (header as { cwd?: unknown }).cwd || null
      completed += 1
      await pacer.beat(completed, sessions.length)
      return {
        kind: 'ok',
        sessionId,
        state,
        title,
        depth,
        cwd: typeof cwd === 'string' ? cwd : null,
        eventsCounted: sessionEventsCounted,
      }
    },
  )

  for (const outcome of outcomes) {
    sessionsTotal += 1
    if (outcome.kind === 'missing-header') {
      sessionsFailed += 1
    } else if (outcome.kind === 'pending') {
      sessionsPending += 1
    } else if (outcome.kind === 'empty') {
      sessionsOk += 1
    } else if (outcome.kind === 'failed') {
      sessionsFailed += 1
      if (failed.length < 50) failed.push(outcome.sessionId)
      logFailure('readSession ' + outcome.sessionId + ' failed: ' + outcome.error)
    } else {
      titles.set(outcome.sessionId, outcome.title)
      // mergeSessionValue is pure — the returned aggregate replaces the old one.
      a = mergeSessionValue(a, outcome.state, outcome.sessionId, now, outcome.depth, outcome.cwd)
      eventsCounted += outcome.eventsCounted
      sessionsOk += 1
    }
  }

  deps.storeIndex(rankSessions(a.sessions, Number.MAX_SAFE_INTEGER))
  deps.storeFailed(failed)
  return finalizeOverview({
    aggregate: a,
    now,
    mode: 'scan',
    sessionsTotal,
    sessionsOk,
    sessionsFailed,
    sessionsPending,
    eventsCounted,
    titles,
    providerNames,
    failedSessionIds: failed,
    magpie: deps.magpie,
  })
}
