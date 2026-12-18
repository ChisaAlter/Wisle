/**
 * Per-(sessionId, turn) Next-Prompt suggestion business model.
 * Owns suggestion caching, acceptance/dismissal ledger, seen-text deduplication,
 * and in-flight regeneration cancellation outside React component refs so a
 * resident InputBar never leaks suggestion state across sessions.
 */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NextPromptRequestOptions } from '../contract/slots.ts'
import type { NextPromptResult } from '../../next-prompt-contract.ts'

/** Published view slice consumed by InputBar for the active session. */
export interface NextPromptViewState {
  readonly suggestion: NextPromptResult | null
  readonly regenerating: boolean
}

/** Request function supplied by the composer wiring for a target session. */
export type NextPromptRequester = (
  signal: AbortSignal,
  options?: NextPromptRequestOptions,
) => Promise<NextPromptResult>

/** Inputs evaluated whenever eligibility or active session changes. */
export interface NextPromptSyncInput {
  readonly sessionId: SessionId | undefined
  readonly canSuggest: boolean
  readonly running: boolean
  readonly enabled: boolean
  readonly request: NextPromptRequester | undefined
}

interface SessionSuggestionRecord {
  /** Latest non-null suggestion returned for this session. */
  latest: NextPromptResult | null
  /** Last accepted suggestion sequence for this session. */
  acceptedSeq: number | null
  /** Last dismissed suggestion sequence for this session. */
  dismissedSeq: number | null
  /** Settled sequence where auto-fetching should not re-run until a new turn completes. */
  settledSeq: number | null
  /** Deduplicated texts already shown for one sequence. */
  seen: { seq: number; texts: string[] } | null
  /** True only after observing a live `running: true -> false` transition on this session. */
  turnCompleted: boolean
  /** Last observed `running` boolean for edge detection. */
  lastRunning: boolean
}

const EMPTY_VIEW: NextPromptViewState = Object.freeze({
  suggestion: null,
  regenerating: false,
})

const MAX_SEEN_PROMPTS = 5
const SETTLE_DELAY_MS = 180

/**
 * Isolated business model for composer next-prompt suggestions, keyed by
 * `(sessionId, turn/seq)` so session switches and regeneration races stay
 * strictly scoped.
 */
export class NextPromptModel {
  private readonly store = createSnapshotStore<NextPromptViewState>(EMPTY_VIEW)
  private readonly records = new Map<SessionId, SessionSuggestionRecord>()
  private activeSessionId: SessionId | undefined
  private fetchTimer: number | undefined
  private fetchController: AbortController | null = null
  private regenController: AbortController | null = null
  private disposed = false

  /** Observable view state for the currently bound surface session. */
  readonly state: ObservableSnapshot<NextPromptViewState> = this.store

  private ensureRecord(sessionId: SessionId, initialRunning: boolean): SessionSuggestionRecord {
    let record = this.records.get(sessionId)
    if (record === undefined) {
      record = {
        latest: null,
        acceptedSeq: null,
        dismissedSeq: null,
        settledSeq: null,
        seen: null,
        turnCompleted: false,
        lastRunning: initialRunning,
      }
      this.records.set(sessionId, record)
    }
    return record
  }

  private publish(suggestion: NextPromptResult | null, regenerating: boolean): void {
    const prev = this.store.getSnapshot()
    if (prev.suggestion === suggestion && prev.regenerating === regenerating) return
    this.store.set({ suggestion, regenerating })
  }

  private cancelAutoFetch(): void {
    if (this.fetchTimer !== undefined) {
      window.clearTimeout(this.fetchTimer)
      this.fetchTimer = undefined
    }
    this.fetchController?.abort()
    this.fetchController = null
  }

  private cancelRegeneration(): void {
    this.regenController?.abort()
    this.regenController = null
  }

  private recordSeen(record: SessionSuggestionRecord, seq: number, text: string): readonly string[] {
    if (record.seen === null || record.seen.seq !== seq) {
      record.seen = { seq, texts: [text] }
      return record.seen.texts
    }
    if (!record.seen.texts.includes(text)) {
      record.seen.texts.push(text)
      if (record.seen.texts.length > MAX_SEEN_PROMPTS) {
        record.seen.texts.splice(0, record.seen.texts.length - MAX_SEEN_PROMPTS)
      }
    }
    return record.seen.texts
  }

  /**
   * Reconcile the model with the active session's live state and eligibility.
   * Aborts stale requests from previous sessions and never auto-dispatches on
   * idle historical session switches.
   */
  sync(input: NextPromptSyncInput): void {
    if (this.disposed) return
    const { sessionId, canSuggest, running, enabled, request } = input
    const switched = this.activeSessionId !== sessionId
    if (switched) {
      this.cancelAutoFetch()
      this.cancelRegeneration()
      this.activeSessionId = sessionId
    }

    if (sessionId === undefined) {
      this.cancelAutoFetch()
      this.cancelRegeneration()
      this.publish(null, false)
      return
    }

    const record = this.ensureRecord(sessionId, running)
    if (switched) {
      // Entering a session resets live-turn completion tracking so historical
      // idle sessions never auto-dispatch auxiliary completions on switch.
      record.lastRunning = running
      record.turnCompleted = false
    } else {
      if (record.lastRunning && !running) {
        record.turnCompleted = true
      }
      record.lastRunning = running
    }

    if (running || !enabled) {
      record.latest = null
      record.settledSeq = null
      record.seen = null
      if (!enabled) record.dismissedSeq = null
      this.cancelAutoFetch()
      this.cancelRegeneration()
      this.publish(null, false)
      return
    }

    if (!canSuggest || request === undefined) {
      this.cancelAutoFetch()
      this.cancelRegeneration()
      this.publish(null, false)
      return
    }

    if (record.latest !== null && record.latest.text !== null && record.latest.seq !== null) {
      const seq = record.latest.seq
      if (record.acceptedSeq !== seq && record.dismissedSeq !== seq) {
        this.publish(record.latest, this.regenController !== null)
        return
      }
    }

    if (record.settledSeq !== null || !record.turnCompleted) {
      this.cancelAutoFetch()
      this.publish(null, false)
      return
    }

    // Already fetching for this active session.
    if (this.fetchController !== null) return

    this.publish(null, false)
    const controller = new AbortController()
    this.fetchController = controller
    this.fetchTimer = window.setTimeout(() => {
      this.fetchTimer = undefined
      void request(controller.signal).then((result) => {
        if (controller.signal.aborted || this.disposed || this.activeSessionId !== sessionId) return
        if (result.text === null || result.seq === null) return
        const current = this.records.get(sessionId)
        if (current === undefined) return
        if (current.acceptedSeq === result.seq || current.dismissedSeq === result.seq) {
          current.settledSeq = result.seq
          return
        }
        current.latest = result
        this.recordSeen(current, result.seq, result.text)
        this.publish(result, false)
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) console.warn('Next-prompt suggestion failed:', error)
      }).finally(() => {
        if (this.fetchController === controller) this.fetchController = null
      })
    }, SETTLE_DELAY_MS)
  }

  /**
   * Mark the active suggestion as accepted and return its text, or null when
   * no active suggestion is eligible.
   */
  accept(sessionId: SessionId | undefined): string | null {
    if (sessionId === undefined || sessionId !== this.activeSessionId) return null
    const current = this.store.getSnapshot().suggestion
    if (current?.text == null || current.seq === null) return null
    const record = this.records.get(sessionId)
    if (record === undefined) return null
    this.cancelAutoFetch()
    this.cancelRegeneration()
    record.acceptedSeq = current.seq
    record.settledSeq = current.seq
    record.latest = null
    this.publish(null, false)
    return current.text
  }

  /** Dismiss the active suggestion for the current `(sessionId, seq)`. */
  dismiss(sessionId: SessionId | undefined): boolean {
    if (sessionId === undefined || sessionId !== this.activeSessionId) return false
    const current = this.store.getSnapshot().suggestion
    if (current?.text == null || current.seq === null) return false
    const record = this.records.get(sessionId)
    if (record === undefined) return false
    this.cancelAutoFetch()
    this.cancelRegeneration()
    record.dismissedSeq = current.seq
    record.settledSeq = current.seq
    record.latest = null
    this.publish(null, false)
    return true
  }

  /** Request a regenerated suggestion for the active `(sessionId, seq)`, skipping seen texts. */
  regenerate(sessionId: SessionId | undefined, request: NextPromptRequester | undefined): void {
    if (sessionId === undefined || sessionId !== this.activeSessionId || request === undefined) return
    const view = this.store.getSnapshot()
    if (view.regenerating || view.suggestion?.text == null || view.suggestion.seq === null) return
    const record = this.records.get(sessionId)
    if (record === undefined) return
    const skipped = [...this.recordSeen(record, view.suggestion.seq, view.suggestion.text)]
    this.cancelRegeneration()
    const controller = new AbortController()
    this.regenController = controller
    this.publish(view.suggestion, true)
    void request(controller.signal, { force: true, skipped }).then((result) => {
      if (controller.signal.aborted || this.disposed || this.activeSessionId !== sessionId) return
      if (result.text === null || result.seq === null) return
      record.latest = result
      this.recordSeen(record, result.seq, result.text)
      this.publish(result, false)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) console.warn('Next-prompt regeneration failed:', error)
    }).finally(() => {
      if (this.regenController === controller) {
        this.regenController = null
        const latest = this.store.getSnapshot()
        if (latest.regenerating) this.publish(latest.suggestion, false)
      }
    })
  }

  /** Drop cached state for a disposed or evicted session. */
  forget(sessionId: SessionId): void {
    this.records.delete(sessionId)
    if (this.activeSessionId === sessionId) {
      this.cancelAutoFetch()
      this.cancelRegeneration()
      this.publish(null, false)
    }
  }

  /** Cancel pending timers and requests when the owning surface unmounts. */
  dispose(): void {
    this.disposed = true
    this.cancelAutoFetch()
    this.cancelRegeneration()
    this.records.clear()
  }
}
