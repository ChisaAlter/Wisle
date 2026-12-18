/**
 * Session definitions: the event, header, and surface types; the `Session` and
 * `SessionStore` interfaces; the `Context.sessions`, `session/*` event, and
 * Typert lookup declarations; and the constants, type guards, validators, and
 * pure functions that read or check a session log. This package provides no
 * service: the Session Store plugin provides `ctx.sessions`.
 *
 * @module @deepseek-ai/dsh-session
 */

import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { TypertLookup } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionEvent, SessionId } from './types.ts'
import type { Session } from './session.ts'
import type { SessionStore } from './store.ts'
import { validateSessionEventData, validateSurfaceMetadata } from './surface.ts'
import { assertMessageEventShape } from './validation.ts'
import { REDACTION_FAILURE_TEXT } from './redaction-core.ts'

export { buildForkSeed } from './fork.ts'
export { SessionForkError } from './fork-error.ts'
export type { SessionForkErrorCode } from './fork-error.ts'
export * from './types.ts'
export * from './redaction-core.ts'
export { repairMalformedToolCalls } from './tool-transcript.ts'
export type { Session } from './session.ts'
export type { SessionStore } from './store.ts'
export type { AssistantMessage, DeveloperMessage, SystemMessage, ToolResultMessage, UserMessage } from '@deepseek-ai/dsh-llm'
export { pendingInteractionResumePlan } from './pending-interaction-recovery.ts'
export type { PendingInteractionResumePlan } from './pending-interaction-recovery.ts'
export { interruptedTurnClosers, ToolCallRecovery, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN } from './repair.ts'
export type { SystemSurfaceNode, SessionSurface, SurfaceFoldReplacement, SurfaceFoldResult, SessionMessageProjection, SessionMessageProjectionContext } from './surface.ts'
export { deriveEventMessage, isAppendSurfaceEvent, isReplacementSurfaceEvent, isSurfaceEvent, isSurfaceEligibleType } from './surface.ts'
export { KNOWN_SESSION_EVENT_TYPES, MESSAGE_PROJECTION_EVENT_TYPES } from './known-event-types.ts'
export { buildSessionHeader, checkSessionLog, needsInheritedSeedMarker } from './validation.ts'
export type { CheckSessionLogResult, SessionSeedMode, SurfaceTransitionValidator } from './validation.ts'

/**
 * Synchronous sanitizer invoked before committing durable session events.
 * Must be pure/synchronous (never awaits network I/O) and fail closed on error.
 */
export type SessionAppendSanitizer = (type: string, data: unknown) => unknown

let globalAppendSanitizer: SessionAppendSanitizer | undefined
const scopedAppendSanitizers = new WeakMap<object, SessionAppendSanitizer>()
const fallbackSanitizerStack: Array<{ readonly token: object; readonly sanitizer: SessionAppendSanitizer }> = []

/**
 * Install or clear the synchronous session-append sanitizer (owned by `@deepseek-ai/dsh-tools`).
 * Passing `scope` (typically `ctx[Context.root]`) scopes the sanitizer to that host context so
 * concurrent contexts never overwrite each other; returns an idempotent disposer.
 */
export function setSessionAppendSanitizer(
  sanitizer: SessionAppendSanitizer | undefined,
  scope?: object,
): () => void {
  if (scope !== undefined) {
    if (sanitizer === undefined) {
      scopedAppendSanitizers.delete(scope)
      for (let i = fallbackSanitizerStack.length - 1; i >= 0; i -= 1) {
        if (fallbackSanitizerStack[i]?.token === scope) fallbackSanitizerStack.splice(i, 1)
      }
      return () => {}
    }
    const entry = { token: scope, sanitizer }
    scopedAppendSanitizers.set(scope, sanitizer)
    for (let i = fallbackSanitizerStack.length - 1; i >= 0; i -= 1) {
      if (fallbackSanitizerStack[i]?.token === scope) fallbackSanitizerStack.splice(i, 1)
    }
    fallbackSanitizerStack.push(entry)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (scopedAppendSanitizers.get(scope) === sanitizer) {
        scopedAppendSanitizers.delete(scope)
      }
      const idx = fallbackSanitizerStack.indexOf(entry)
      if (idx !== -1) fallbackSanitizerStack.splice(idx, 1)
    }
  }
  globalAppendSanitizer = sanitizer
  if (sanitizer === undefined) return () => {}
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (globalAppendSanitizer === sanitizer) {
      globalAppendSanitizer = undefined
    }
  }
}

/** Read the currently installed synchronous session-append sanitizer, if any. */
export function getSessionAppendSanitizer(scope?: object): SessionAppendSanitizer | undefined {
  if (scope !== undefined) {
    const scoped = scopedAppendSanitizers.get(scope)
    if (scoped !== undefined) return scoped
  }
  if (globalAppendSanitizer !== undefined) return globalAppendSanitizer
  return fallbackSanitizerStack.at(-1)?.sanitizer
}

function readSafeField(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object') return undefined
  try {
    return (obj as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function readSafeNumber(obj: unknown, key: string, fallback = 0): number {
  const val = readSafeField(obj, key)
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function readSafeString(obj: unknown, key: string, fallback = ''): string {
  const val = readSafeField(obj, key)
  return typeof val === 'string' ? val : fallback
}

/**
 * Deterministic fail-closed fallback payload when an append sanitizer throws,
 * ensuring `Session.append` never leaks raw plaintext AND never breaks recovery
 * or `turn/end` bookkeeping.
 */
export function fallbackSanitizedEventData(type: string, data: unknown): unknown {
  if (type === 'tool/result') {
    const msg = readSafeField(data, 'message')
    const callId = readSafeString(msg, 'toolCallId', '') || 'redaction-fallback'
    const msgId = readSafeString(msg, 'id', '') || `redaction-fallback:${callId}`
    return {
      turn: readSafeNumber(data, 'turn', 0),
      step: readSafeNumber(data, 'step', 0),
      message: {
        role: 'tool',
        id: msgId,
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: REDACTION_FAILURE_TEXT }],
        isError: true,
      },
      error: {
        name: 'RedactionError',
        code: 'REDACTION_ENGINE_FAILURE',
      },
    }
  }
  if (type === 'tool/call') {
    return {
      turn: readSafeNumber(data, 'turn', 0),
      step: readSafeNumber(data, 'step', 0),
      callId: readSafeString(data, 'callId', ''),
      name: readSafeString(data, 'name', ''),
      arguments: JSON.stringify({ error: REDACTION_FAILURE_TEXT }),
    }
  }
  if (type === 'turn/end') {
    return {
      turn: readSafeNumber(data, 'turn', 0),
      reason: {
        kind: 'error',
        error: {
          message: REDACTION_FAILURE_TEXT,
          code: 'REDACTION_ENGINE_FAILURE',
        },
      },
    }
  }
  if (type === 'tool/ptc-dispatch-start') {
    return {
      rootCallId: readSafeString(data, 'rootCallId', ''),
      parentCallId: readSafeString(data, 'parentCallId', ''),
      subCallId: readSafeString(data, 'subCallId', ''),
      name: readSafeString(data, 'name', ''),
      arguments: { error: REDACTION_FAILURE_TEXT },
    }
  }
  if (type === 'tool/ptc-dispatch') {
    return {
      rootCallId: readSafeString(data, 'rootCallId', ''),
      parentCallId: readSafeString(data, 'parentCallId', ''),
      subCallId: readSafeString(data, 'subCallId', ''),
      name: readSafeString(data, 'name', ''),
      arguments: { error: REDACTION_FAILURE_TEXT },
      isError: true,
      content: [{ type: 'text', text: REDACTION_FAILURE_TEXT }],
      error: {
        name: 'RedactionError',
        code: 'REDACTION_ENGINE_FAILURE',
      },
    }
  }
  if (type === 'hook/result') {
    return { error: REDACTION_FAILURE_TEXT }
  }
  return { error: REDACTION_FAILURE_TEXT }
}

/**
 * Apply the active synchronous session-append sanitizer fail-closed.
 * Returns `data` untouched when no sanitizer is installed.
 */
export function sanitizeSessionAppendData(type: string, data: unknown, scope?: object): unknown {
  const sanitizer = getSessionAppendSanitizer(scope)
  if (sanitizer === undefined) return data
  try {
    return sanitizer(type, data)
  } catch {
    return fallbackSanitizedEventData(type, data)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    /**
     * Read-only creation announcement after store entry.
     * New events reject until every synchronous listener has returned successfully.
     * A synchronous throw vetoes creation and rolls back with a paired disposal;
     * detach requested during dispatch is deferred.
     * A returned-promise rejection is logged but cannot retroactively veto this
     * synchronous boundary.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
     * receive only sessions entered through that agent's context.
     * @param session - the session just entered and announced.
     * @mode emit
     */
    'session/created'(this: Scoped<Session>, session: Session): void
    /**
     * Emitted once when an announced session leaves the store, including
     * publication rollback, but never for an entry whose creation announcement
     * did not begin. Listener failures are logged and contained.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.
     * @param session - the session that is no longer live in the store.
     * @mode emit
     */
    'session/disposed'(this: Scoped<Session>, session: Session): void
    /**
     * Post-commit, fire-and-forget append feed. The listener snapshot resolves
     * before the log push, but callbacks run after it; observer failures are
     * logged and contained without making the committed append fail.
     * Array append commits every member before publishing them in order;
     * `session.seq` and `session.surface` already include the complete batch.
     * `session.currentBatchPublication` identifies the member being delivered.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
     * receive only events from sessions entered through that agent's context.
     * @param session - the session whose log grew.
     * @param event - the appended event, exactly as recorded.
     * @mode emit
     */
    'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
    /**
     * Awaited parallel durability checkpoint: every listener runs and the
     * caller awaits all of them, with no waterfall veto. Scope-filtered dispatch
     * (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.
     * @param session - the session whose buffered events must reach durable storage.
     * @mode parallel
     */
    'session/flush'(this: Scoped<Session>, session: Session): Promise<void> | void
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertLookupMap {
    session: TypertLookup<Session, SessionId>
  }
}

/**
 * Validate an exclusively owned event and deeply freeze its identified message
 * without copying the event. The caller transfers an object graph that no
 * producer retains and that shares no mutable children with another event.
 * Use {@link snapshotSessionEvent} when exclusive ownership is not guaranteed.
 * @param event - exclusively owned event imported across a trusted boundary.
 * @returns the same event object with a validated, deeply frozen message.
 * @throws when event-local surface metadata, request-header fields, or message invariants are invalid; history relations are not checked.
 */
export function adoptSessionEvent<T extends SessionEvent>(event: T): T {
  validateSessionEventData(event, `session event at seq ${event.seq}`)
  validateSurfaceMetadata(event)
  assertMessageEventShape(
    event,
    `session event at seq ${event.seq}`,
  )
  switch (event.type) {
    case 'user/message':
      deepFreeze(event.data)
      break
    case 'developer/message':
    case 'system/message':
    case 'assistant/message':
    case 'tool/result':
      deepFreeze(event.data.message)
      break
    default:
      // SessionEventMap is merge-extensible; plugin-owned events carry no core message.
      break
  }
  return event
}

/**
 * Detach one event while preserving deep immutability for its identified message.
 * @param event - event imported across a query or persistence boundary.
 * @returns a detached event snapshot with a validated, deeply frozen message.
 */
export function snapshotSessionEvent<T extends SessionEvent>(event: T): T {
  return adoptSessionEvent(structuredClone(event))
}

export { decodeSeqRanges, encodeSeqRanges } from './seq-ranges.ts'
