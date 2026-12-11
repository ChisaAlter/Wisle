/**
 * Hard monotonic convergence gate for `agent/turn-stopping`.
 *
 * Enforces four non-negotiable convergence invariants per turn:
 * 1. At most `MAX_TURN_STOPPING_INTERCEPTS` (3) structured intercepts per turn.
 * 2. One fixed wall-clock deadline (`deadlineMs`) locked on the first stop check.
 * 3. First intercept freezes the mandatory obligation ID set and trusted phase;
 *    subsequent intercepts are granted ONLY when frozen obligations strictly shrink
 *    OR the trusted phase strictly advances (model self-claims, heartbeats, or
 *    newly spawned obligations NEVER reset budget or expand the frozen set).
 * 4. Exhausting budget, stalling without monotonic progress, or hitting `deadlineMs`
 *    releases the turn immediately with `{ kind: 'incomplete', ... }`.
 *
 * Never awaits unbounded tree waits (`waitForTreeWork`) — decisions rely solely on
 * structured facts submitted synchronously/boundedly during `agent/turn-stopping`.
 * @module dsh-agent-loop/turn-stopping-gate
 */

import {
  DEFAULT_TURN_STOPPING_DEADLINE_MS,
  MAX_TURN_STOPPING_INTERCEPTS,
} from '@deepseek-ai/dsh-agent'
import type {
  TurnStoppingInterceptRequest,
  TurnStoppingTurnEnds,
} from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'

/** Normalized structured fact captured during one `agent/turn-stopping` check. */
interface NormalizedInterceptRequest {
  readonly obligationIds: readonly string[]
  readonly phase: number | string
  readonly reason: string
  readonly guidance?: string
}

/** Decision returned by {@link TurnStoppingConvergenceGate.evaluate} after listeners settle. */
export type TurnStoppingGateDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'continue'; readonly message: UserMessage; readonly interceptCount: number }
  | { readonly kind: 'incomplete'; readonly reason: Extract<TurnEndReason, { kind: 'incomplete' }> }

/** Options for one per-turn convergence gate instance. */
export interface TurnStoppingGateOptions {
  readonly deadlineBudgetMs?: number
  readonly now?: () => number
}

function normalizeObligationIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeRequest(raw: TurnStoppingInterceptRequest): NormalizedInterceptRequest | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const obligationIds = normalizeObligationIds(raw.obligationIds)
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
  if (obligationIds.length === 0 && reason.length === 0) return undefined
  const phase = typeof raw.phase === 'number' && Number.isFinite(raw.phase)
    ? raw.phase
    : typeof raw.phase === 'string' && raw.phase.trim().length > 0
      ? raw.phase.trim()
      : 0
  const guidance = typeof raw.guidance === 'string' && raw.guidance.trim().length > 0
    ? raw.guidance.trim()
    : undefined
  return {
    obligationIds,
    phase,
    reason: reason.length > 0 ? reason : `unresolved obligations: ${obligationIds.join(', ')}`,
    ...(guidance === undefined ? {} : { guidance }),
  }
}

function aggregatePhase(requests: readonly NormalizedInterceptRequest[]): number | string {
  const first = requests[0]
  if (first === undefined) return 0
  if (requests.length === 1) return first.phase
  if (requests.every((req): req is NormalizedInterceptRequest & { phase: number } => typeof req.phase === 'number')) {
    return Math.max(...requests.map(req => req.phase))
  }
  return requests.map(req => String(req.phase)).sort().join('|')
}

/** Per-turn monotonic convergence state machine owned exclusively by `ReactLoopAgent`. */
export class TurnStoppingConvergenceGate {
  private readonly deadlineBudgetMs: number
  private readonly now: () => number
  private deadlineMs: number | undefined
  private interceptCount = 0
  private frozenObligationIds: ReadonlySet<string> | undefined
  private previousRemainingFrozen: ReadonlySet<string> | undefined
  private lastTrustedPhase: number | string | undefined
  private readonly seenStringPhases = new Set<string>()

  constructor(options: TurnStoppingGateOptions = {}) {
    const budget = options.deadlineBudgetMs ?? DEFAULT_TURN_STOPPING_DEADLINE_MS
    this.deadlineBudgetMs = Number.isFinite(budget) && budget >= 0 ? budget : DEFAULT_TURN_STOPPING_DEADLINE_MS
    this.now = options.now ?? Date.now
  }

  /**
   * Open one stop-check collector for `agent/turn-stopping`.
   * Locks the turn's wall-clock `deadlineMs` on first call and never extends it.
   */
  beginCheck(candidateReason: TurnEndReason): {
    readonly turnEnds: TurnStoppingTurnEnds
    readonly evaluate: () => TurnStoppingGateDecision
  } {
    if (this.deadlineMs === undefined) {
      this.deadlineMs = this.now() + this.deadlineBudgetMs
    }
    const lockedDeadlineMs = this.deadlineMs
    const requests: NormalizedInterceptRequest[] = []
    const reportedIds = new Set<string>()

    const requestIntercept = (raw: TurnStoppingInterceptRequest): void => {
      const normalized = normalizeRequest(raw)
      if (normalized === undefined) return
      requests.push(normalized)
      for (const id of normalized.obligationIds) reportedIds.add(id)
    }

    const currentObligations = (): readonly string[] => {
      if (this.frozenObligationIds !== undefined) {
        return Object.freeze([...this.frozenObligationIds])
      }
      return Object.freeze([...reportedIds])
    }

    const turnEnds: TurnStoppingTurnEnds = {
      reason: candidateReason,
      get obligations(): readonly string[] {
        return currentObligations()
      },
      interceptCount: this.interceptCount,
      maxIntercepts: MAX_TURN_STOPPING_INTERCEPTS,
      deadlineMs: lockedDeadlineMs,
      requestIntercept,
    }

    const evaluate = (): TurnStoppingGateDecision => {
      if (requests.length === 0) {
        return { kind: 'allow' }
      }

      const nowMs = this.now()
      const compositePhase = aggregatePhase(requests)

      // Invariant 1: Hard wall-clock deadline releases the turn as incomplete.
      if (nowMs >= lockedDeadlineMs) {
        const remaining = this.remainingObligationList(reportedIds)
        return {
          kind: 'incomplete',
          reason: {
            kind: 'incomplete',
            reason: 'turn-stopping convergence deadline exceeded',
            ...(remaining.length > 0 ? { obligationIds: remaining } : {}),
          },
        }
      }

      // Invariant 2: Hard per-turn cap (3 intercepts) releases the turn as incomplete.
      if (this.interceptCount >= MAX_TURN_STOPPING_INTERCEPTS) {
        const remaining = this.remainingObligationList(reportedIds)
        return {
          kind: 'incomplete',
          reason: {
            kind: 'incomplete',
            reason: `turn-stopping max intercepts (${MAX_TURN_STOPPING_INTERCEPTS}) exceeded`,
            ...(remaining.length > 0 ? { obligationIds: remaining } : {}),
          },
        }
      }

      // Invariant 3: First intercept freezes mandatory obligations and initial trusted phase.
      if (this.frozenObligationIds === undefined) {
        this.frozenObligationIds = new Set(reportedIds)
        this.previousRemainingFrozen = new Set(reportedIds)
        this.lastTrustedPhase = compositePhase
        if (typeof compositePhase === 'string') this.seenStringPhases.add(compositePhase)
        this.interceptCount += 1
        return {
          kind: 'continue',
          interceptCount: this.interceptCount,
          message: this.buildRepairMessage(requests, [...this.frozenObligationIds]),
        }
      }

      // Subsequent intercepts: strictly check monotonic progress against frozen obligations & trusted phase.
      // Newly spawned obligation IDs never expand `frozenObligationIds` and never reset `interceptCount`.
      const remainingFrozen = new Set<string>()
      for (const id of this.frozenObligationIds) {
        if (reportedIds.has(id)) remainingFrozen.add(id)
      }
      const prevSize = this.previousRemainingFrozen?.size ?? this.frozenObligationIds.size
      const obligationsReduced = remainingFrozen.size < prevSize
      const phaseAdvanced = this.hasPhaseAdvanced(compositePhase)

      // If all frozen obligations are already cleared and phase did not advance, do not chase newly spawned work.
      if (remainingFrozen.size === 0 && !phaseAdvanced) {
        return { kind: 'allow' }
      }

      // Stalled: neither frozen obligation reduction nor monotonic phase advance -> release as incomplete.
      if (!obligationsReduced && !phaseAdvanced) {
        const remaining = [...remainingFrozen]
        return {
          kind: 'incomplete',
          reason: {
            kind: 'incomplete',
            reason: 'turn-stopping stalled without monotonic progress',
            ...(remaining.length > 0 ? { obligationIds: remaining } : {}),
          },
        }
      }

      this.previousRemainingFrozen = remainingFrozen
      if (phaseAdvanced) {
        this.lastTrustedPhase = compositePhase
        if (typeof compositePhase === 'string') this.seenStringPhases.add(compositePhase)
      }
      this.interceptCount += 1
      const activeIds = remainingFrozen.size > 0 ? [...remainingFrozen] : [...reportedIds]
      return {
        kind: 'continue',
        interceptCount: this.interceptCount,
        message: this.buildRepairMessage(requests, activeIds),
      }
    }

    return { turnEnds, evaluate }
  }

  private hasPhaseAdvanced(nextPhase: number | string): boolean {
    if (this.lastTrustedPhase === undefined) return false
    if (typeof nextPhase === 'number' && typeof this.lastTrustedPhase === 'number') {
      return nextPhase > this.lastTrustedPhase
    }
    if (typeof nextPhase === 'string') {
      return nextPhase.length > 0 && !this.seenStringPhases.has(nextPhase)
    }
    return false
  }

  private remainingObligationList(reportedIds: ReadonlySet<string>): string[] {
    if (this.frozenObligationIds !== undefined) {
      const remaining = [...this.frozenObligationIds].filter(id => reportedIds.has(id))
      if (remaining.length > 0) return remaining
      return [...this.frozenObligationIds]
    }
    return [...reportedIds]
  }

  private buildRepairMessage(
    requests: readonly NormalizedInterceptRequest[],
    obligationIds: readonly string[],
  ): UserMessage {
    const reasons = requests.map(req => `- ${req.reason}`).join('\n')
    const guidanceLines = requests
      .map(req => req.guidance)
      .filter((line): line is string => line !== undefined)
    const parts = [
      `Turn closing intercepted (${this.interceptCount}/${MAX_TURN_STOPPING_INTERCEPTS}). Complete the remaining mandatory obligations before ending this turn:`,
      reasons,
    ]
    if (obligationIds.length > 0) {
      parts.push(`Frozen obligations: ${obligationIds.join(', ')}`)
    }
    if (guidanceLines.length > 0) {
      parts.push(`Guidance:\n${guidanceLines.join('\n')}`)
    }
    return createUserMessage({
      content: [{ type: 'text', text: parts.join('\n\n') }],
      source: {
        kind: 'turn-stopping-gate',
        form: 'notice',
        summary: `turn-stopping repair (${this.interceptCount}/${MAX_TURN_STOPPING_INTERCEPTS})`,
      },
    })
  }
}
