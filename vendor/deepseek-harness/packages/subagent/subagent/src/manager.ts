/**
 * Owns subagent startup, message admission, cold resume, and execution lifetimes.
 * One child lock orders input acceptance and closure; one activation map owns
 * capacity, runtime ownership, and resource release across all providers.
 *
 * @module @deepseek-ai/dsh-subagent/manager
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-working-directory'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, CreateAgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { contentHasImage, createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionObservation, SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import {
  appendDelegatedPolicyOverrides, applyChildComposition, captureDelegatedPolicyOverrides,
  childSessionMeta, resolveChildAgentOptions, resolveChildDepth, WORKING_TREE_SEED_CONTEXT,
} from './child-agent.ts'
import type { ChildComposition, DelegatedPolicyOverrides } from './child-agent.ts'
import {
  createAgentMessage, createSettlementMessage, withResultDeliveryGuidance,
} from './continuation-messages.ts'
import { installSubagentArchiveAdmission } from './archive-admission.ts'
import { foldSubagentDescriptor, snapshotSubagentDescriptor } from './descriptor.ts'
import type { SubagentDescriptorData } from './descriptor.ts'
import { catalogNames, establishCatalogChild, establishExternalCatalogChild } from './catalog.ts'
import { SubagentError } from './error.ts'
import { requireInitialModel, restorationOptions } from './model-selection.ts'
import type { LifecycleEmitter } from './lifecycle.ts'
import { ROOT_AGENT_NAME, SiblingNameReservations, agentAddress, joinAgentPath, parentAgentPath } from './names.ts'
import type { SiblingNameReservation } from './names.ts'
import type { SubagentCatalogEntry, SubagentIdentityProjection } from './projection-types.ts'
import type { SubagentRunId } from './types.ts'
import type {
  ContinuationAdmission, SubagentInterruptAuthority, SubagentInterruptOptions,
  SubagentCapacity, SubagentProvider, SubagentActivationSpec, SubagentActivation, SubagentMemberNames,
  SubagentStartRequest, SubagentRun, SubagentSendMessageOptions, SubagentResult, SubagentRunInfo,
  ResolvedSubagentStartRequest, SubagentWorktreeSpec, SubagentBriefAdmissionResult, SubagentBriefEnvelope,
  SubagentBriefOutcome, SubagentBriefSlotState,
} from './types.ts'
import { finalizeIsolatedSubagentWorktree, rollbackIsolatedSubagentWorktree } from './worktree.ts'
import { attachStructuredRuntime } from './structured.ts'
import type { StructuredAttachment } from './structured.ts'
import type { SubagentDelivery } from './control-types.ts'
import { ActivationPool, ChildLock, activationAgent, captureLocalResult, foldLocalResult, observeLocalFailure, requireLocalActivation } from './activation.ts'
import { AssistantOutputFold } from './assistant-output.ts'
import type { Activation, ActivationResource, LocalActivation } from './activation.ts'

/** Inputs shared by model steering and human prompt delivery. */
type ChildDeliveryOptions = {
  readonly delivery: SubagentDelivery
  readonly source: MessageSource
  readonly signal: AbortSignal
  /** Recheck the original model caller at final inbox admission. */
  readonly authorize?: () => void
  /** Record successful inbox admission before another asynchronous operation can intervene. */
  readonly onAccepted?: () => void
}

/** Package-private hooks supplied by the owning service. */
interface SubagentHost {
  admitContinuation(policy: string, admission: ContinuationAdmission): Promise<void>
  /** Read the current descriptor identity through the service-owned projection. */
  identityOf(session: Session): SubagentIdentityProjection | undefined
  /** Read a live Session's direct-child catalog through the service-owned projection. */
  catalogOf(session: Session): readonly SubagentCatalogEntry[]
  /** Publish lifecycle events through the owning service's scoped dispatcher. */
  readonly emitLifecycle: LifecycleEmitter
}

/** Inputs shared by fresh and resumed Activation materialization. */
interface MaterializeBase {
  provider: string
  root: Agent
  ancestors: readonly SessionId[]
  /** Slash-separated names from the root, undefined when any link is unnamed. */
  path: string | undefined
  signal: AbortSignal
  delivery?: 'parent' | 'caller' | undefined
  worktree?: SubagentWorktreeSpec | undefined
}

/** Creation inputs for a local residency or one external backend execution. */
type MaterializeInputs = MaterializeBase & (
  | {
    kind: 'local'
    childId: SessionId
    /**
     * Creation inputs; absent for a cold resume, which loads the persisted
     * session — including the delegation policy events a fresh creation seeded,
     * so a resume never re-captures the parent's policy.
     */
    create?: {
      /** Live creator used only while establishing the child. */
      parent: Agent
      /** Absolute initial directory captured before selecting the fork point. */
      cwd: string
      /** Exclusive parent log offset captured at admission; undefined for a fresh child. */
      forkAsOf: SessionLogOffset | undefined
      meta: NonNullable<CreateAgentOptions['meta']>
      /** Policy captured at delegation: the parent's sandbox override plus the approval pin. */
      delegatedPolicies: DelegatedPolicyOverrides
      /** Child-owned composition record appended after the inherited marker. */
      descriptor: SubagentDescriptorData
      /** Complete model choice captured at delegation. */
      initialModel: ModelSelection
    }
    /** Pre-folded descriptor supplied by cold restoration so setup avoids a deprecated log scan. */
    restoredDescriptor?: SubagentDescriptorData
    agentOptions: AgentOptions
    composition: ChildComposition
    outputSchema?: ObjectJsonSchema | undefined
    /** Restore only to record durable state; see {@link Activation.maintenance}. */
    maintenance?: boolean
  }
  | { kind: 'external'; start: (signal: AbortSignal) => Promise<SubagentRun> }
)

/**
 * One admitted materialization and the exact live ancestry observed at its
 * synchronous admission point. Retaining identities lets a scoped teardown
 * keep waiting even if an intermediate Agent leaves the registry meanwhile.
 */
interface Materialization {
  readonly root: Agent
  readonly settled: Promise<void>
  readonly controller: AbortController
  ancestors?: readonly SessionId[] | undefined
}

/** Residency state observed by the natural-settlement watcher. */
type SettlementState = 'closed' | 'retry' | 'wait' | 'ready'

/** Result of the final child-lock settlement decision. */
type SettlementAttempt =
  | Exclude<SettlementState, 'ready'>
  | { readonly done: Promise<void> }

/** Render only the safe outer message from execution or teardown failures. */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown teardown failure'
}

/**
 * Derive durable parked status from a session's persisted events.
 * Scans in reverse for the latest `subagent/parked` event so parked state
 * survives host restarts and suppresses automatic wakes until explicitly resumed.
 * A subsequent `turn/start` clears parked status even if an explicit unpark event
 * was lost before a crash.
 */
export function isSessionParked(events: readonly SessionEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'turn/start') {
      return false
    }
    if (event?.type === 'subagent/parked') {
      const data = event.data as { parked?: unknown } | undefined
      return data?.parked === true
    }
  }
  return false
}

/** Check whether a child session's own events record a working-tree seed snapshot. */
function hasWorkingTreeSeed(events: readonly SessionEvent[]): boolean {
  return events.some(event => event.type === 'subagent/worktree-seed')
}

/** Whether the most recent `subagent/parked` log event still records `parked: true`. */
function hasLatestParkedLogMarker(events: readonly SessionEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'subagent/parked') {
      const data = event.data as { parked?: unknown } | undefined
      return data?.parked === true
    }
  }
  return false
}

interface BriefSlotRecord {
  readonly rootRunId: string
  readonly runId: string
  readonly generation: number
  finalized: boolean
  lastSeq: number
  readonly unresolvedDecisions: Map<string, number>
  latest: SubagentBriefEnvelope
}

const VALID_BRIEF_STATES = new Set(['working', 'final', 'needs_you'])

/**
 * State tracker enforcing cross-runtime three-state brief envelope invariants:
 * - `final` is an absorbing state per `(runId, generation)` (rejects late `working`, `needs_you`, or duplicate `final`).
 * - A higher `generation` or new `runId` starts a fresh lifecycle cleanly.
 * - Unresolved mandatory `needs_you` decisions (`decisionId`) hard-reject a success `final` until resolved.
 */
export class SubagentBriefTracker {
  private readonly slots = new Map<string, BriefSlotRecord>()
  private readonly maxGenerationByRun = new Map<string, number>()

  private key(runId: string, generation: number): string {
    return `${runId}\u0000${generation}`
  }

  /** Admit one three-state brief envelope after enforcing absorbing-final and unresolved-decision guards. */
  admit(envelope: SubagentBriefEnvelope): SubagentBriefAdmissionResult {
    if (
      envelope === null
      || typeof envelope !== 'object'
      || typeof envelope.rootRunId !== 'string' || envelope.rootRunId.trim().length === 0
      || typeof envelope.runId !== 'string' || envelope.runId.trim().length === 0
      || typeof envelope.generation !== 'number' || !Number.isSafeInteger(envelope.generation) || envelope.generation < 0
      || typeof envelope.seq !== 'number' || !Number.isSafeInteger(envelope.seq) || envelope.seq < 0
      || !VALID_BRIEF_STATES.has(envelope.state)
      || typeof envelope.summary !== 'string'
    ) {
      return {
        accepted: false,
        code: 'invalid_envelope',
        reason: 'brief envelope is missing required rootRunId, runId, generation, seq, state, or summary fields',
      }
    }

    const latestGen = this.maxGenerationByRun.get(envelope.runId)
    if (latestGen !== undefined && envelope.generation < latestGen) {
      return {
        accepted: false,
        code: 'stale_generation',
        reason: `brief generation ${envelope.generation} for run "${envelope.runId}" is older than active generation ${latestGen}`,
      }
    }

    const slotKey = this.key(envelope.runId, envelope.generation)
    const existing = this.slots.get(slotKey)

    // Invariant 1: `final` is an absorbing state for `(runId, generation)`.
    if (existing?.finalized === true) {
      return {
        accepted: false,
        code: 'already_finalized',
        reason: `run "${envelope.runId}" generation ${envelope.generation} has already settled final; ignoring "${envelope.state}"`,
      }
    }

    // Invariant 2: Unresolved mandatory `needs_you` decision hard-rejects a success `final`.
    if (envelope.state === 'final') {
      const isSuccessFinal = envelope.outcome === undefined || envelope.outcome === 'succeeded'
      if (isSuccessFinal && existing !== undefined && existing.unresolvedDecisions.size > 0) {
        const pendingIds = [...existing.unresolvedDecisions.keys()].join(', ')
        return {
          accepted: false,
          code: 'unresolved_mandatory_decision',
          reason: `cannot commit succeeded final for run "${envelope.runId}" generation ${envelope.generation} while mandatory needs_you decisions remain open: ${pendingIds}`,
        }
      }
    }

    const slot: BriefSlotRecord = existing ?? {
      rootRunId: envelope.rootRunId,
      runId: envelope.runId,
      generation: envelope.generation,
      finalized: false,
      lastSeq: envelope.seq,
      unresolvedDecisions: new Map<string, number>(),
      latest: envelope,
    }

    if (envelope.state === 'needs_you' && typeof envelope.decisionId === 'string' && envelope.decisionId.trim().length > 0) {
      const rev = typeof envelope.revision === 'number' && Number.isSafeInteger(envelope.revision) && envelope.revision > 0
        ? envelope.revision
        : 1
      slot.unresolvedDecisions.set(envelope.decisionId.trim(), rev)
    }

    if (envelope.state === 'final') {
      slot.finalized = true
    }

    if (envelope.seq > slot.lastSeq) slot.lastSeq = envelope.seq
    slot.latest = envelope
    this.slots.set(slotKey, slot)
    if (latestGen === undefined || envelope.generation > latestGen) {
      this.maxGenerationByRun.set(envelope.runId, envelope.generation)
    }

    return { accepted: true, envelope }
  }

  /** Mark a mandatory `needs_you` decision resolved so the `(runId, generation)` may commit a success `final`. */
  resolveDecision(runId: string, generation: number, decisionId: string, revision?: number): boolean {
    const slot = this.slots.get(this.key(runId, generation))
    if (slot === undefined) return false
    const trimmed = decisionId.trim()
    const recordedRevision = slot.unresolvedDecisions.get(trimmed)
    if (recordedRevision === undefined) return false
    if (revision !== undefined && revision < recordedRevision) return false
    return slot.unresolvedDecisions.delete(trimmed)
  }

  /** Next monotonic sequence number for `(runId, generation)`. */
  nextSeq(runId: string, generation: number): number {
    const slot = this.slots.get(this.key(runId, generation))
    return slot === undefined ? 1 : slot.lastSeq + 1
  }

  /** Inspect current brief state for `(runId, generation)`. */
  getSlot(runId: string, generation: number): SubagentBriefSlotState | undefined {
    const slot = this.slots.get(this.key(runId, generation))
    if (slot === undefined) return undefined
    return {
      rootRunId: slot.rootRunId,
      runId: slot.runId,
      generation: slot.generation,
      finalized: slot.finalized,
      lastSeq: slot.lastSeq,
      unresolvedDecisionIds: Object.freeze([...slot.unresolvedDecisions.keys()]),
      latest: slot.latest,
    }
  }
}

function stopReasonToBriefOutcome(stopReason: SubagentResult['stopReason']): SubagentBriefOutcome {
  switch (stopReason) {
    case 'completed': return 'succeeded'
    case 'aborted': return 'aborted'
    default: return 'failed'
  }
}

function summarizeBriefOutput(terminal: SubagentResult): string {
  for (const block of terminal.output) {
    if (block.type === 'text' && block.text.trim().length > 0) {
      return block.text.trim().slice(0, 240)
    }
  }
  return `Subagent finished with stopReason=${terminal.stopReason}`
}

/** Own subagent requests and the resources of every live activation. */
export class SubagentManager {
  /** Cross-runtime three-state brief envelope tracker enforcing absorbing-final and unresolved-decision guards. */
  readonly briefs = new SubagentBriefTracker()
  /** Child session id → its live Activation. Process-local, never durable. */
  private readonly resident = new Map<SessionId, Activation>()
  /** Root identities retain their pool across child settlement without retaining dead roots. */
  private readonly rootPools = new WeakMap<Agent, ActivationPool>()
  /** Materializations admitted before drain, tracked through publication or rollback. */
  private readonly materializations = new Set<Materialization>()
  /** Activations currently inside a synchronous interrupt pass, guarding reentrant cycles. */
  private readonly interrupting = new WeakSet<Activation>()
  /** Per-child serializer shared by delivery, release, and disposal. */
  private readonly locks = new ChildLock()
  /** Structural Cordis owner of every Activation handle. */
  private readonly ownerCtx: Context
  /** Exact subagent tree roots whose host teardown has closed admission. */
  private readonly closingRoots = new Set<Agent>()
  /** Sibling names held by creations that have not committed their catalog entry. */
  private readonly names = new SiblingNameReservations()
  /** Process-local cache of durably parked child sessions (synced with `subagent/parked` session events). */
  private readonly parkedSessions = new Set<SessionId>()
  private draining = false

  /**
   * Build one manager inside the service's Agent-injected context.
   * @param ctx - context providing Agents, Sessions, and teardown ownership.
   * @param host - descriptor reads and lifecycle publication owned by the service.
   * @param maxActiveSubagents - the current configured child capacity.
   */
  constructor(
    private readonly ctx: Context,
    private readonly host: SubagentHost,
    private readonly maxActiveSubagents: () => number,
  ) {
    // Drain managed instances before Cordis releases their owning scope.
    const scope = ctx.plugin(function activationOwner() {})
    this.ownerCtx = scope.ctx
    // This scope outlives every activation, including one whose child was
    // disposed by another owner and has already released its own listeners.
    // Global, because a child may run under a scope this manager is not in.
    scope.ctx.on('session/event', (session, event) => {
      const activation = this.resident.get(session.id)
      if (activation?.kind === 'local' && activation.handle.agent.session === session) foldLocalResult(activation, event)
    }, { global: true })
    installSubagentArchiveAdmission(ctx, (agent) => {
      const activation = this.resident.get(agent.id)
      return activation !== undefined && activationAgent(activation) === agent ? activation.ancestors : undefined
    }, session => host.identityOf(session))
    ctx.on('agent/disposed', ({ agent }) => {
      this.closingRoots.delete(agent)
      this.parkedSessions.delete(agent.id)
      const activation = this.resident.get(agent.id)
      if (activation?.kind === 'local' && activation.handle.agent === agent) {
        void this.close(activation, () => this.finishDisposal(activation, false)).catch((error: unknown) => {
          this.reportTeardownFailure(activation, error)
        })
      }
    })
    ctx.effect(function* (this: SubagentManager) {
      yield scope.dispose
      // A rejected drain skips the disposers yielded before it, which would
      // leave the scope's global listener on the session/event dispatch.
      yield async () => {
        try {
          await this.drain()
        } finally {
          await scope.dispose()
        }
      }
    }.bind(this), 'subagents.manager()')
  }

  /**
   * Interrupt one live continuable child's current turn under the supplied authority.
   * When `cascade` is enabled (the default), live resident descendants and matching
   * in-flight child materializations under the target are interrupted leaf-to-root first.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - a trusted user operation or exact live ancestor Agent.
   * @param options - cascade control; defaults to `{ cascade: true }`.
   */
  interrupt(
    targetSessionId: SessionId,
    authority: SubagentInterruptAuthority,
    options?: SubagentInterruptOptions,
  ): void {
    if (authority.kind === 'ancestor') {
      const caller = authority.agent
      if (this.ctx.agents.get(caller.id) !== caller) {
        throw new SubagentError(
          `interrupting "${targetSessionId}" requires the exact live ancestor agent`,
          'UNAUTHORIZED',
        )
      }
      if (caller.id === targetSessionId) {
        throw new SubagentError(
          `agent "${caller.id}" cannot interrupt itself`,
          'UNAUTHORIZED',
        )
      }
    }
    const activation = this.resident.get(targetSessionId)
    if (activation === undefined) return
    if (authority.kind === 'ancestor'
      && (this.rootOf(authority.agent) !== activation.root || !activation.ancestors.includes(authority.agent.id))) {
      throw new SubagentError(
        `subagent "${targetSessionId}" is not a live descendant of agent "${authority.agent.id}"`,
        'UNAUTHORIZED',
      )
    }

    const cascade = options?.cascade ?? true
    if (cascade) {
      // Abort pending child materializations descending from the target before signalling leaves.
      for (const pending of this.materializations) {
        if (pending.root === activation.root && pending.ancestors?.includes(activation.childId) === true) {
          pending.controller.abort({ kind: authority.kind === 'user' ? 'user' : 'parent' })
        }
      }
    }

    const targets: Activation[] = cascade
      ? [...this.resident.values()]
        .filter(item =>
          item === activation
          || (item.root === activation.root && item.ancestors.includes(activation.childId)))
        // Leaf-to-root order: deepest descendants first, target root last.
        .sort((left, right) => right.ancestors.length - left.ancestors.length)
      : [activation]

    const scheduled: Activation[] = []
    for (const item of targets) {
      // Disposal already stopped a closing handle, and interrupting already tracks active stack frames.
      if (this.resident.get(item.childId) !== item || item.closing !== undefined || this.interrupting.has(item)) {
        continue
      }
      this.interrupting.add(item)
      scheduled.push(item)
    }

    const kind = authority.kind === 'user' ? 'user' : 'parent'
    const atMs = Date.now()
    try {
      for (const item of scheduled) {
        // Re-check in case an earlier leaf cancel synchronously removed or began closing an ancestor.
        if (this.resident.get(item.childId) !== item || item.closing !== undefined) {
          continue
        }
        if (item.kind === 'local') {
          this.parkedSessions.add(item.childId)
          try {
            item.handle.agent.session.append('subagent/parked', { parked: true, reason: kind, atMs })
          } catch (_error: unknown) {
            // Best-effort durable append; in-memory parked set still suppresses wakes for this residency.
          }
          item.handle.agent.cancel({ kind }, { keepInbox: true })
        } else {
          item.controller.abort({ kind })
          // The settlement observer reports teardown failures.
          void this.dispose(item).catch(() => undefined)
        }
      }
    } finally {
      for (const item of scheduled) {
        this.interrupting.delete(item)
      }
    }
  }

  /** Whether a live or persisted session id is durably parked by an interrupt and awaiting explicit resume. */
  async isParked(sessionId: SessionId, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    const resident = this.resident.get(sessionId)
    if (resident?.kind === 'local') {
      return this.isAgentParked(resident.handle.agent)
    }
    const liveAgent = this.ctx.get('agents')?.get(sessionId)
    if (liveAgent !== undefined) {
      return this.isAgentParked(liveAgent)
    }
    const openSession = this.ctx.get('sessions')?.get(sessionId)
    if (openSession !== undefined) {
      return isSessionParked(openSession.snapshotEvents())
    }
    if (this.parkedSessions.has(sessionId)) return true
    const query = this.ctx.get('sessionQuery')
    if (query !== undefined) {
      try {
        using source = await query.observeSession(sessionId, {
          ...(signal === undefined ? {} : { signal }),
          projectionMode: 'none',
        })
        return isSessionParked(source.events)
      } catch (error: unknown) {
        if (signal?.aborted) throw error
        return false
      }
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return false
    try {
      await using handle = await persistence.open(sessionId, 'read', signal === undefined ? undefined : { signal })
      const { events } = await handle.read(0, undefined, signal === undefined ? undefined : { signal })
      return isSessionParked(events)
    } catch (error: unknown) {
      if (signal?.aborted) throw error
      return false
    }
  }

  /** Inspect both in-memory cache and persisted `subagent/parked` events on a live agent. */
  private isAgentParked(agent: Agent): boolean {
    if (this.parkedSessions.has(agent.id)) return true
    const events = agent.session.snapshotEvents()
    const parked = isSessionParked(events)
    if (parked) this.parkedSessions.add(agent.id)
    return parked
  }

  /** Clear durable parked state ONLY for an explicitly addressed session (never its descendants). */
  private clearParkedOnExplicitResume(agent: Agent): void {
    const wasParked = this.isAgentParked(agent)
    this.parkedSessions.delete(agent.id)
    if (!wasParked) return
    try {
      agent.session.append('subagent/parked', { parked: false, reason: 'resumed', atMs: Date.now() })
    } catch (_error: unknown) {
      // Unpark cache already cleared for the resumed turn.
    }
  }

  /**
   * Close admission, await every already-admitted materialization through
   * publication or rollback, then dispose every agent in the subagent tree.
   */
  async drain(): Promise<void> {
    this.draining = true
    for (const pending of this.materializations) pending.controller.abort()
    await Promise.all([...this.materializations].map(materialization => materialization.settled))
    try {
      await this.disposeRoots([...this.resident.values()], 'activation(s)')
    } finally {
      this.parkedSessions.clear()
    }
  }

  /**
   * Join progressing subagent tree work for its root, leaving idle parked inboxes resident.
   * @param root - exact live subagent tree root; ordinary members return false.
   * @returns whether work was joined and the host must recheck root completion.
   */
  async waitForTreeWork(root: Agent): Promise<boolean> {
    if (this.rootOf(root) !== root) return false
    let observed = false
    while (true) {
      const pending = [...this.materializations].filter(item => item.root === root)
      const children = [...this.resident.values()].filter(item => item.root === root)
      observed ||= children.some(item => item.kind === 'local' && item.handle.agent.status !== 'idle')
      await Promise.all(children.flatMap(item => item.kind === 'local' ? [item.handle.agent.whenIdle()] : []))
      const waits: Promise<unknown>[] = pending.map(item => item.settled)
      for (const item of children) {
        if (item.kind === 'external' || item.closing !== undefined) {
          waits.push(item.result.promise.catch(() => undefined))
          continue
        }
        if (item.handle.agent.status !== 'idle') {
          waits.push(item.handle.agent.whenIdle())
          continue
        }
        const inbox = item.handle.agent.inbox
        if (item.failureAt === undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) continue
        waits.push(Promise.race([item.result.promise.catch(() => undefined), item.poke.promise]))
      }
      if (waits.length > 0) {
        observed = true
        await Promise.all(waits)
        continue
      }
      // A descendant can be published while whenIdle follows another child.
      if ([...this.materializations].some(item => item.root === root && !pending.includes(item))
        || [...this.resident.values()].some(item => item.root === root && !children.includes(item))) continue
      return observed
    }
  }

  /**
   * Stop every member of the selected subagent trees; ordinary members do not close a subagent tree.
   * @param parents - exact live subagent tree roots whose instances must stop.
   */
  async drainDescendants(parents: readonly Agent[]): Promise<void> {
    const roots = new Set(parents.filter(root => this.ctx.agents.get(root.id) === root && this.rootOf(root) === root))
    for (const root of roots) this.closingRoots.add(root)
    const pending = [...this.materializations].filter(item => roots.has(item.root))
    for (const item of pending) item.controller.abort()
    const targets = [...this.resident.values()].filter(item => roots.has(item.root))
    const disposal = this.disposeRoots(targets, 'scoped activation(s)')
    const [disposed] = await Promise.allSettled([disposal, ...pending.map(item => item.settled)])
    if (disposed.status === 'rejected') throw disposed.reason
  }

  /** Whether the root still owns live or in-flight subagent work. */
  hasTreeWork(root: Agent): boolean {
    return [...this.resident.values()].some(item => item.root === root)
      || [...this.materializations].some(item => item.root === root)
  }

  /**
   * Admit and publish a unified cross-runtime three-state brief envelope.
   * Enforces absorbing `final` per `(runId, generation)` and hard-rejects
   * succeeded `final` while mandatory `needs_you` decisions remain open.
   */
  publishBrief(envelope: SubagentBriefEnvelope, root?: Agent): SubagentBriefAdmissionResult {
    const admitted = this.briefs.admit(envelope)
    if (!admitted.accepted) return admitted
    const resolvedRoot = root ?? [...this.resident.values()].find(item => item.runId === envelope.runId)?.root
    if (resolvedRoot !== undefined) {
      this.host.emitLifecycle('subagent/brief', admitted.envelope, resolvedRoot)
    }
    return admitted
  }

  /** Mark a mandatory `needs_you` decision resolved for `(runId, generation)`. */
  resolveBriefDecision(runId: string, generation: number, decisionId: string, revision?: number): boolean {
    return this.briefs.resolveDecision(runId, generation, decisionId, revision)
  }

  /** Inspect tracked brief state for `(runId, generation)`. */
  getBriefSlot(runId: string, generation: number): SubagentBriefSlotState | undefined {
    return this.briefs.getSlot(runId, generation)
  }

  /** Stop selected managed children and their resident descendants without closing the root. */
  async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    const root = this.rootOf(parent)
    const selected = new Set(childIds)
    const direct = [...this.resident.values()].filter(item => selected.has(item.childId)
      && item.root === root && item.ancestors.at(-1) === parent.id)
    const ids = new Set(direct.map(item => item.childId))
    await this.disposeRoots([...this.resident.values()].filter(item => item.root === root
      && (ids.has(item.childId) || item.ancestors.some(id => ids.has(id)))), 'scoped activation(s)')
  }

  /**
   * Start one continuable background child and resolve at initial inbox acceptance.
   * Every earlier failure disposes any created handle and rolls back Activation
   * and its capacity slot without returning either id.
   * @param spec - provider, delegation request, and caller cancellation.
   * @param currentProvider - returns the bound provider for its history declaration;
   *   throws `PROVIDER_CHANGED` once that provider was removed or replaced.
   * @returns the durable child id and accepted initial prompt message id.
   */
  async startLocal(
    spec: SubagentActivationSpec,
    currentProvider: () => SubagentProvider,
  ): Promise<SubagentActivation & { messageId: MessageId }> {
    if (spec.environment?.cwd !== undefined && !isAbsolute(spec.environment.cwd)) throw new Error('managed child cwd must be an absolute path')
    const parent = spec.parent
    this.assertAdmitting(parent)
    const ancestry = this.ancestryForChild(parent)
    const reservation = this.reserveName(parent, spec.name)
    const path = joinAgentPath(this.pathOf(parent, ancestry.root), reservation.name)
    try {
      return await this.startLocalNamed(spec, currentProvider, ancestry, reservation, path)
    } finally {
      reservation.release()
    }
  }

  /** Create one local child under a name reserved before any await. */
  private startLocalNamed(
    spec: SubagentActivationSpec,
    currentProvider: () => SubagentProvider,
    ancestry: Pick<MaterializeBase, 'root' | 'ancestors'>,
    reservation: SiblingNameReservation,
    path: string | undefined,
  ): Promise<SubagentActivation & { messageId: MessageId }> {
    const parent = spec.parent
    return this.trackStartup(ancestry.root, spec.signal, async (signal) => {
      const persistence = spec.delivery === 'caller' ? this.ctx.get('sessionPersistence') : this.requirePersistence()
      const childId = spec.childId ?? brandString<SessionId>(randomUUID())
      this.assertChildIdAvailable(childId)
      const childDepth = resolveChildDepth(parent, spec.maxDepth)
      const agentOptions = resolveChildAgentOptions(parent, spec.agentOptions, childDepth)
      const initialModel = requireInitialModel(agentOptions)
      const sandboxModeOverride = spec.sandboxModeOverride ?? spec.environment?.sandboxModeOverride
      const delegatedApproval = spec.delegatedApproval ?? spec.environment?.delegatedApproval
      // Capture before the first await: a later parent switch belongs to the
      // parent's future, not to this child. Also validates sandboxModeOverride synchronously.
      const delegatedPolicies = captureDelegatedPolicyOverrides(
        parent,
        sandboxModeOverride === undefined ? undefined : { sandboxModeOverride },
      )
      const descriptor = snapshotSubagentDescriptor({
        mode: 'continuable',
        provider: spec.provider,
        label: spec.label,
        ...spec.environment?.agentPreset === undefined ? {} : { agentPreset: spec.environment.agentPreset },
        ...spec.environment?.admissionPolicy === undefined ? {} : { admissionPolicy: spec.environment.admissionPolicy },
        ...sandboxModeOverride === undefined ? {} : { sandboxModeOverride },
        ...delegatedApproval === true ? { delegatedApproval: true } : {},
      })

      if (spec.environment?.admissionPolicy !== undefined) {
        await this.host.admitContinuation(spec.environment.admissionPolicy, { parent, childId, reason: 'start' })
      }
      signal.throwIfAborted()
      if (spec.agentOptions?.provider !== undefined || spec.agentOptions?.model !== undefined
        || spec.agentOptions?.reasoningEffort !== undefined) {
        await this.validateModelSelection(parent.ctx, initialModel, signal)
      }
      const cwd = await this.resolveDirectory({ ...spec, ...spec.environment?.cwd === undefined ? {} : { cwd: spec.environment.cwd } }, signal)
      const forkAsOf = currentProvider().inheritsParentContext
        ? parent.session.seq
        : undefined
      signal.throwIfAborted()
      this.assertAdmitting(parent)

      let established!: Activation
      const messageId = await this.locks.run(childId, async () => {
        signal.throwIfAborted()
        this.assertAdmitting(parent)
        this.assertChildIdAvailable(childId)
        if (spec.childId !== undefined) {
          const persisted = await persistence?.stat(childId, { signal: signal })
          signal.throwIfAborted()
          this.assertAdmitting(parent)
          this.assertChildIdAvailable(childId)
          if (persisted !== undefined) {
            throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
          }
        }
        const activation = await this.materialize({
          kind: 'local',
          childId,
          provider: spec.provider,
          ...ancestry,
          path,
          create: {
            parent,
            cwd,
            forkAsOf,
            meta: childSessionMeta(parent, childDepth, spec.environment?.agentPreset ?? spec.agentPreset, spec.environment?.cwd),
            delegatedPolicies,
            descriptor,
            initialModel,
          },
          agentOptions,
          composition: { agentPreset: spec.environment?.agentPreset ?? spec.agentPreset },
          signal,
          delivery: spec.delivery,
          outputSchema: spec.outputSchema,
          ...(spec.worktree === undefined ? {} : { worktree: spec.worktree }),
        })
        established = activation
        const child = requireLocalActivation(activation).handle.agent
        const childHeader = child.session.header
        const task = createAgentMessage(parent, agentAddress(this.pathOf(parent, ancestry.root), parent.id), spec.prompt)
        return await this.submitMaterialized(
          activation,
          spec.delivery !== 'caller'
            ? withResultDeliveryGuidance([...task.content])
            : [...task.content],
          { source: task.source, signal, delivery: 'queue', authorize: () => { this.assertAdmitting(parent) } },
          ancestry.root,
          () => {
            this.assertAdmitting(parent)
            establishCatalogChild(parent.session, childHeader, descriptor, reservation.name)
          },
        )
      })
      return { ...this.receipt(established), childId, messageId }
    }, ancestry.ancestors)
  }

  /**
   * Start an external backend under activation ownership.
   * @param spec - task, provider, cancellation, and delivery policy.
   * @param start - execution bound to the checked provider.
   * @returns the accepted activation and its result/disposal capabilities.
   */
  async startExternal(
    spec: SubagentActivationSpec,
    start: (request: ResolvedSubagentStartRequest) => Promise<SubagentRun>,
  ): Promise<SubagentActivation> {
    const { delivery, name: requestedName, parent } = spec
    this.assertAdmitting(parent)
    const ancestry = this.ancestryForChild(parent)
    if (delivery === 'caller' && requestedName !== undefined) {
      throw new SubagentError('agent names require a cataloged child; caller-delivered external runs are not cataloged', 'UNSUPPORTED_CAPABILITY')
    }
    // Only parent-delivered external runs enter the catalog, so only they hold a name.
    const reservation = delivery === 'parent' ? this.reserveName(parent, requestedName) : undefined
    const path = joinAgentPath(this.pathOf(parent, ancestry.root), reservation?.name)
    try {
      return await this.startExternalNamed(spec, start, ancestry, reservation, path)
    } finally {
      reservation?.release()
    }
  }

  /** Start one external execution, cataloging parent-delivered runs under their reserved name. */
  private startExternalNamed(
    spec: SubagentActivationSpec,
    start: (request: ResolvedSubagentStartRequest) => Promise<SubagentRun>,
    ancestry: Pick<MaterializeBase, 'root' | 'ancestors'>,
    reservation: SiblingNameReservation | undefined,
    path: string | undefined,
  ): Promise<SubagentActivation> {
    const { provider, delivery, childId: _childId, name: _name, ...request } = spec
    const parent = request.parent
    return this.trackStartup(ancestry.root, spec.signal, async (signal) => {
      let activation: Activation | undefined
      try {
        const cwd = await this.resolveDirectory(spec, signal)
        activation = await this.materialize({
          kind: 'external',
          provider,
          ...ancestry,
          path,
          signal,
          delivery,
          ...(spec.worktree === undefined ? {} : { worktree: spec.worktree }),
          start: signal => start({
            ...request, cwd, signal,
          }),
        })
        this.assertAdmitting(parent)
        signal.throwIfAborted()
        if (reservation !== undefined) {
          establishExternalCatalogChild(parent.session, activation.childId, spec.label, reservation.name)
        }
        this.accept(activation)
        return this.receipt(activation)
      } catch (error: unknown) {
        if (activation !== undefined) {
          try {
            await this.dispose(activation)
          } catch (cleanupError: unknown) {
            this.ctx.logger.warn(`subagent "${activation.childId}" admission rollback failed: ${failureMessage(cleanupError)}`)
          }
        }
        throw error
      }
    }, ancestry.ancestors)
  }

  /** Capture the explicit or inherited directory while the parent still owns startup. */
  private async resolveDirectory(request: Pick<SubagentStartRequest, 'parent' | 'cwd'>, signal: AbortSignal): Promise<string> {
    const cwd = request.cwd !== undefined && isAbsolute(request.cwd)
      ? request.cwd
      : resolve(await this.ctx.workingDirectory.ensure(request.parent, signal), request.cwd ?? '.')
    signal.throwIfAborted()
    return cwd
  }

  /**
   * Resolve the live subagent tree root from runtime ownership, independent of creator residency.
   * @param caller - exact live Agent selecting the subagent tree.
   * @returns the live subagent tree root.
   * @throws when the caller has no active runtime owner.
   */
  rootOf(caller: Agent): Agent {
    if (this.ctx.agents.get(caller.id) !== caller) {
      throw new SubagentError('subagent tree access requires the exact live caller', 'UNAUTHORIZED')
    }
    const identity = this.host.identityOf(caller.session)
    const delegated = caller.session.header.origin === 'subagent' || identity != null && caller.session.isOwnSeq(identity.seq)
    const activation = this.resident.get(caller.id)
    if (activation !== undefined && activationAgent(activation) === caller
      && this.ctx.agents.get(activation.root.id) === activation.root) return activation.root
    if (delegated || activation !== undefined) {
      throw new SubagentError('agent has no active runtime owner', 'UNAUTHORIZED')
    }
    return caller
  }

  /** Capture creation ancestry separately from the root that owns the new instance. */
  private ancestryForChild(creator: Agent): Pick<MaterializeBase, 'root' | 'ancestors'> {
    const root = this.rootOf(creator)
    const ancestors = this.resident.get(creator.id)?.ancestors ?? []
    return { root, ancestors: [...ancestors, creator.id] }
  }

  /** Claim a sibling name against the creator's committed catalog and in-flight siblings. */
  private reserveName(parent: Agent, requested: string | undefined): SiblingNameReservation {
    return this.names.reserve(parent, catalogNames(this.host.catalogOf(parent.session)), requested)
  }

  /** Path of an exact live tree member: `''` for the root, undefined for unnamed history. */
  private pathOf(member: Agent, root: Agent): string | undefined {
    return member === root ? '' : this.resident.get(member.id)?.path
  }

  /**
   * Report the model-facing names of a live member and its direct creator.
   * @param agent - exact live root or resident tree member.
   * @returns `lead` for the root, otherwise the member's and creator's names or Session ids.
   * @throws when the caller has no active runtime owner.
   */
  namesOf(agent: Agent): SubagentMemberNames {
    const root = this.rootOf(agent)
    if (root === agent) return { self: ROOT_AGENT_NAME }
    // rootOf returns another root only for the caller's own resident Activation.
    const activation = this.resident.get(agent.id) as Activation
    const parentId = activation.ancestors.at(-1) as SessionId
    const parentPath = activation.path === undefined
      ? parentId === root.id ? '' : this.resident.get(parentId)?.path
      : parentAgentPath(activation.path)
    return { self: agentAddress(activation.path, agent.id), parent: agentAddress(parentPath, parentId) }
  }

  /**
   * Deliver to another agent in the subagent tree, restoring only the target when absent.
   * @param sender - exact live root or resident continuable Agent.
   * @param targetId - another member's durable Session id.
   * @param content - model-authored message blocks.
   * @param options - cancellation before inbox acceptance.
   * @returns the accepted inbox message id.
   */
  async sendMessage(sender: Agent, targetId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions): Promise<MessageId> {
    options.signal.throwIfAborted()
    const root = this.rootOf(sender)
    if (sender.id === targetId) throw new SubagentError('send_message requires another agent in the subagent tree', 'UNAUTHORIZED')
    this.assertAdmitting(sender)
    const message = createAgentMessage(sender, agentAddress(this.pathOf(sender, root), sender.id), content)
    const activation = this.resident.get(sender.id)
    return this.deliverToMember(root, targetId, [...message.content], {
      signal: options.signal, delivery: 'steer', source: message.source,
      authorize: () => { this.assertAdmitting(sender) },
      onAccepted: () => {
        if (activation?.kind === 'local' && activation.ancestors.at(-1) === targetId) {
          activation.omitClosingText = true
        }
      },
    })
  }

  /** Resolve the live owner through verified creation edges without activating ancestors. */
  private async resolveCreationAncestry(
    source: SessionObservation, signal: AbortSignal, root?: Agent,
  ): Promise<Pick<MaterializeBase, 'root' | 'ancestors' | 'path'>> {
    const ancestors: SessionId[] = []
    const names: (string | undefined)[] = []
    const seen = new Set<SessionId>([source.header.id])
    let { header, projections, inheritedEventCount } = source
    const pathFromRoot = (): string | undefined => names.reduce<string | undefined>(joinAgentPath, '')
    while (true) {
      signal.throwIfAborted()
      const parentId = header.parentSession
      const identity = projections?.values.subagent
      if (parentId === undefined || identity == null || identity.seq < inheritedEventCount) break
      if (seen.has(parentId)) throw new SubagentError('cyclic subagent creation ancestry', 'UNAUTHORIZED')
      seen.add(parentId)
      using parent = await this.observeContinuation(parentId, signal)
      const entry = parent.projections?.values.subagentCatalog?.find(entry => entry.id === header.id)
      if (entry === undefined) {
        throw new SubagentError('subagent is absent from its creator catalog', 'UNAUTHORIZED')
      }
      ancestors.unshift(parentId)
      names.unshift('name' in entry ? entry.name : undefined)
      if (parentId === root?.id) return { root, ancestors, path: pathFromRoot() }
      ;({ header, projections, inheritedEventCount } = parent)
    }
    if (root === undefined && ancestors.length > 0 && header.origin !== 'subagent') {
      const owner = this.ctx.agents.get(header.id)
      if (owner === undefined || this.rootOf(owner) !== owner) {
        throw new SubagentError('subagent tree root is not live', 'CONTINUATION_UNAVAILABLE')
      }
      return { root: owner, ancestors, path: pathFromRoot() }
    }
    throw new SubagentError(`agent "${source.header.id}" is not a member of this subagent tree`, 'UNAUTHORIZED')
  }

  /**
   * Deliver one host-authored prompt through the target's live subagent tree root.
   * Remote callers must be authorized for the target Session before invoking this operation.
   * @param childId - durable continuable subagent session id.
   * @param content - model-visible prompt blocks.
   * @param options - inbox destination, durable attribution, and cancellation before acceptance.
   * @returns the accepted durable message id.
   */
  async deliverPrompt(
    childId: SessionId,
    content: ContentBlock[],
    options: Pick<ChildDeliveryOptions, 'delivery' | 'source' | 'signal'>,
  ): Promise<MessageId> {
    options.signal.throwIfAborted()
    let root = this.resident.get(childId)?.root
    if (root === undefined) {
      using source = await this.observeContinuation(childId, options.signal)
      ;({ root } = await this.resolveCreationAncestry(source, options.signal))
    }
    return this.deliverToMember(root, childId, content, options)
  }

  /**
   * Record a child's next selection without running it or changing user defaults.
   * A cold child is restored for maintenance only: it holds no capacity slot,
   * publishes no lifecycle events, admits no input, and closes before return.
   * @param childId - durable continuable child Session id.
   * @param selection - complete selection; omitted effort follows adapter defaults.
   * @param authority - trusted user operation or exact live creation ancestor.
   * @param signal - cancellation before selection is recorded.
   * @returns the recorded selection after its durability barrier completes.
   */
  async selectModel(
    childId: SessionId,
    selection: Readonly<ModelSelection>,
    authority: SubagentInterruptAuthority,
    signal: AbortSignal,
  ): Promise<ModelSelection> {
    signal.throwIfAborted()
    const selected = { ...selection }
    const ancestry = this.resident.get(childId)
    let root: Agent
    let ancestors: readonly SessionId[]
    if (ancestry !== undefined) {
      ;({ root, ancestors } = ancestry)
    } else {
      using source = await this.observeContinuation(childId, signal)
      ;({ root, ancestors } = await this.resolveCreationAncestry(source, signal))
    }
    this.authorizeSelection(childId, root, ancestors, authority)
    return this.trackStartup(root, signal, async (signal) => {
      while (true) {
        const result = await this.locks.run(childId, async () => {
          signal.throwIfAborted()
          this.authorizeSelection(childId, root, ancestors, authority)
          const activation = this.resident.get(childId)
          if (activation === undefined) {
            await this.validateModelSelection(this.ctx, selected, signal)
            const restored = await this.restoreTarget(root, childId, signal, selected)
            await this.selectWhileMaintained(restored, selected, root, authority)
            return { selected }
          }
          if (activation.root !== root) throw new SubagentError('target belongs to another subagent tree', 'UNAUTHORIZED')
          const { handle } = requireLocalActivation(activation)
          await this.validateModelSelection(this.ctx, selected, signal)
          signal.throwIfAborted()
          this.authorizeSelection(childId, root, activation.ancestors, authority)
          if (activation.closing !== undefined) return { closing: activation.closing }
          await this.recordSelection(handle.agent, selected)
          return { selected }
        })
        if ('selected' in result) return result.selected
        await Promise.allSettled([result.closing])
      }
    })
  }

  /** Recheck exact caller identities after asynchronous validation and storage work. */
  private authorizeSelection(
    childId: SessionId, root: Agent, ancestors: readonly SessionId[], authority: SubagentInterruptAuthority,
  ): void {
    this.assertAdmitting(root)
    if (authority.kind === 'user') return
    const caller = authority.agent
    if (caller.id === childId || this.rootOf(caller) !== root || !ancestors.includes(caller.id)) {
      throw new SubagentError(`subagent "${childId}" is not a descendant of the selecting agent`, 'UNAUTHORIZED')
    }
    this.assertAdmitting(caller)
  }

  /** Validate a choice without persisting adapter-defaulted controls; LLM failures keep their class and code. */
  private async validateModelSelection(ctx: Context, selection: ModelSelection, signal: AbortSignal): Promise<void> {
    const llm = ctx.get('llm')
    if (llm === undefined) {
      throw new SubagentError('cannot validate the selected subagent model because the LLM service is unavailable', 'MODEL_UNAVAILABLE')
    }
    try {
      await llm.resolveCallConfig(selection, signal)
    } catch (error: unknown) {
      signal.throwIfAborted()
      throw error
    }
  }

  /**
   * Record a choice through a maintenance restoration and begin its release
   * from the idle phase it owns. Input that reaches the Agent meanwhile cannot
   * start a turn, and the release cancels it. A restored Agent that an
   * `agent/created` listener already woke rejects the choice with
   * `CONTINUATION_UNAVAILABLE`, and the release cancels the started turn.
   */
  private async selectWhileMaintained(
    activation: Activation, selection: ModelSelection, root: Agent, authority: SubagentInterruptAuthority,
  ): Promise<void> {
    let closed: Promise<void> | undefined
    const close = (): Promise<void> => closed ??= this.close(activation, () => this.finishDisposal(activation, false))
    try {
      const { agent } = requireLocalActivation(activation).handle
      let maintained: Promise<void>
      try {
        maintained = agent.runMaintenance(async () => {
          try {
            this.authorizeSelection(activation.childId, root, activation.ancestors, authority)
            await this.recordSelection(agent, selection)
          } finally {
            // Begin release while this task owns the idle phase; the outer finally observes its outcome.
            void close().catch(() => undefined)
          }
        })
      } catch (error: unknown) {
        // Restoration ends its own maintenance first, so a wake requested during `agent/created` starts a turn.
        throw new SubagentError(
          `subagent "${activation.childId}" received input while restored for model selection; continue it before changing its model`,
          'CONTINUATION_UNAVAILABLE',
          { cause: error },
        )
      }
      await maintained
    } finally {
      try {
        await close()
      } catch (error: unknown) {
        // The selection outcome is already settled; release failure is reported separately.
        this.reportTeardownFailure(activation, error)
      }
    }
  }

  /** Append a choice through the child's live Session and confirm it in the durable log. */
  private async recordSelection(agent: Agent, selection: ModelSelection): Promise<void> {
    const persistence = this.requirePersistence()
    const session = agent.session
    const before = session.seq
    try {
      agent.model.select(selection)
      const appended = session.seq > before
      const recordedSeq = appended ? before : session.seq - 1
      if (!await agent.ctx.sessions.flush(session)) {
        throw new Error('no Session durability listener participated')
      }
      await using stored = await persistence.open(agent.id, 'read')
      const { events } = await stored.read(recordedSeq, 1)
      const event = events[0]
      if (!isDeepStrictEqual(stored.header, session.header) || event?.seq !== recordedSeq
        || (appended && (event.type !== 'model/selection' || !isDeepStrictEqual(event.data, selection)))) {
        throw new Error('the recorded selection is not present in the durable child log')
      }
    } catch (error: unknown) {
      throw this.selectionPersistenceFailure(agent.id, error)
    }
  }

  /** Preserve an uncertain durable outcome instead of reporting that no change occurred. */
  private selectionPersistenceFailure(childId: SessionId, error: unknown): SubagentError {
    return new SubagentError(
      `model selection for subagent "${childId}" may have changed, but persistence could not be confirmed; reload its state before retrying`,
      'PERSISTENCE_UNCONFIRMED',
      { cause: error },
    )
  }

  /** Admit local input synchronously before any teardown can begin. */
  private deliver(activation: Activation, message: UserMessage, delivery: SubagentDelivery): void {
    if (activation.closing !== undefined || activation.maintenance) {
      throw new SubagentError(
        'subagent activation is being disposed; the message was not accepted',
        'ACTIVATION_CLOSING',
      )
    }
    const local = requireLocalActivation(activation)
    if (local.structured?.acceptsInput() === false) {
      throw new SubagentError('subagent is submitting or has submitted its structured result; the message was not accepted', 'INPUT_CLOSED')
    }
    if (delivery === 'steer') local.handle.agent.steer(message)
    else local.handle.agent.followup(message)
  }

  /**
   * Reject one child identity already owned by a live Agent or Session.
   * @param childId - proposed durable child session id.
   */
  private assertChildIdAvailable(childId: SessionId): void {
    if (this.resident.has(childId) || this.ctx.agents.get(childId) !== undefined || this.ctx.get('sessions')?.get(childId) !== undefined) {
      throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
    }
  }

  /**
   * Apply activation admission to a resident parent before delivering input.
   * @param parent - exact live Agent receiving the message.
   * @param message - durable user message to deliver.
   * @param delivery - receiving inbox destination.
   */
  private sendWaking(parent: Agent, message: UserMessage, delivery: SubagentDelivery): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation !== undefined && activationAgent(parentActivation) === parent) {
      try {
        this.deliver(parentActivation, message, delivery)
      } finally {
        this.wake(parentActivation)
      }
      return
    }
    if (delivery === 'steer') parent.steer(message)
    else parent.followup(message)
  }

  /**
   * Reject new work from closing members or subagent trees.
   * @param agent - exact live caller whose instance and subagent tree must admit work.
   */
  private assertAdmitting(agent: Agent): void {
    const closing = this.closingTeardownFor(agent)
    if (closing === undefined) {
      if (this.resident.get(agent.id)?.closing !== undefined) {
        throw new SubagentError(`subagent "${agent.id}" is closing`, 'ACTIVATION_CLOSING')
      }
      return
    }
    throw new SubagentError(
      closing === 'manager'
        ? 'subagents are draining; the operation was not admitted'
        : `subagent tree "${closing.id}" is draining; the operation was not admitted`,
      'DRAINING',
    )
  }

  /**
   * Create or resume one child Agent and publish its Activation.
   * @param inputs - reconstruction and admission inputs for the residency epoch.
   * @returns the published process-local Activation.
   */
  private materialize(inputs: MaterializeInputs): Promise<Activation> {
    this.assertAdmitting(inputs.root)
    inputs.signal.throwIfAborted()
    // Maintenance runs no work, so it does not compete for execution capacity.
    const releaseSlot = inputs.kind === 'local' && inputs.maintenance === true
      ? () => {}
      : this.rootPool(inputs.root).reserve(this.maxActiveSubagents())
    return this.materializeTracked(inputs, releaseSlot).catch((error: unknown) => {
      releaseSlot()
      throw error
    })
  }

  /** Keep subagent tree shutdown and host waits joined to preparation, publication, and rollback. */
  private trackStartup<T>(
    root: Agent,
    signal: AbortSignal,
    start: (signal: AbortSignal, bindAncestors: (ancestors: readonly SessionId[]) => void) => Promise<T>,
    ancestors?: readonly SessionId[],
  ): Promise<T> {
    this.assertAdmitting(root)
    signal.throwIfAborted()
    const settled = Promise.withResolvers<void>()
    const controller = new AbortController()
    const materialization: Materialization = {
      root,
      settled: settled.promise,
      controller,
      ...(ancestors === undefined ? {} : { ancestors }),
    }
    this.materializations.add(materialization)
    const bindAncestors = (resolved: readonly SessionId[]): void => {
      materialization.ancestors = resolved
    }
    return start(AbortSignal.any([signal, controller.signal]), bindAncestors).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'AbortError') this.assertAdmitting(root)
      throw error
    }).finally(() => {
      this.materializations.delete(materialization)
      settled.resolve()
    })
  }

  /**
   * Stop and release one Activation through its memoized close transaction.
   * @param activation - exact residency epoch to close.
   * @returns the shared close transaction.
   */
  private dispose(activation: Activation): Promise<void> {
    return this.close(activation, () => this.finishDisposal(activation, true))
  }

  /** Close admission synchronously and share one release, including startup rollback. */
  private close(activation: Activation, release: () => Promise<void>): Promise<void> {
    if (activation.closing !== undefined) return activation.closing
    const completion = Promise.withResolvers<void>()
    activation.closing = completion.promise
    void release().then(completion.resolve, completion.reject)
    return completion.promise
  }

  /** Dispose independent roots and report every branch failure after all settle. */
  private async disposeRoots(
    roots: readonly Activation[],
    failureSubject: 'activation(s)' | 'scoped activation(s)',
  ): Promise<void> {
    const failures = await Promise.all(roots.map(async (activation) => {
      try {
        await this.dispose(activation)
        return undefined
      } catch (error: unknown) {
        return error
      }
    }))
    const reasons = failures.filter(failure => failure !== undefined)
    if (reasons.length > 0) {
      throw new SubagentError(
        `subagent teardown failed for ${reasons.length} ${failureSubject}: `
        + reasons.map(reason => failureMessage(reason)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
      )
    }
  }

  /** Return the subagent tree teardown that closed admission for this exact Agent. */
  private closingTeardownFor(agent: Agent): Agent | 'manager' | undefined {
    if (this.draining) return 'manager'
    const root = this.rootOf(agent)
    return this.closingRoots.has(root) ? root : undefined
  }

  /**
   * Observe the shared capacity of a live tree member.
   * @param caller - exact live root or resident child selecting the tree.
   * @returns occupied slots and the current configured limit, without reserving capacity.
   */
  capacityOf(caller: Agent): SubagentCapacity {
    return {
      running: this.rootPools.get(this.rootOf(caller))?.size ?? 0,
      limit: this.maxActiveSubagents(),
    }
  }

  /** Share one capacity pool across every instance in a subagent tree. */
  private rootPool(parent: Agent): ActivationPool {
    let pool = this.rootPools.get(parent)
    if (pool === undefined) {
      pool = new ActivationPool()
      this.rootPools.set(parent, pool)
    }
    return pool
  }

  /** Perform one tracked materialization through publication or rollback. */
  private async materializeTracked(
    inputs: MaterializeInputs,
    releaseSlot: () => void,
  ): Promise<Activation> {
    const { provider, root } = inputs
    inputs.signal.throwIfAborted()
    let resource: ActivationResource
    let activationRef: LocalActivation | undefined
    if (inputs.kind === 'external') {
      const controller = new AbortController()
      const cancelStartup = (): void => { controller.abort(inputs.signal.reason) }
      inputs.signal.addEventListener('abort', cancelStartup, { once: true })
      try {
        const run = await inputs.start(controller.signal)
        resource = { kind: 'external', run, controller }
        void run.result.catch(() => undefined)
        try { this.assertChildIdAvailable(run.id) } catch (error: unknown) {
          await run.dispose()
          throw error
        }
      } finally {
        inputs.signal.removeEventListener('abort', cancelStartup)
      }
    } else {
      const { create, childId } = inputs
      const forkEvents = create?.forkAsOf === undefined
        ? undefined
        : await create.parent.session.readEvents(SessionLogOffset(0), create.forkAsOf)
      const forkAt = forkEvents?.findLast(event => event.type === 'turn/end')?.seq
      inputs.signal.throwIfAborted()
      let structured: StructuredAttachment | undefined
      let releaseDelegatedApproval: (() => void) | undefined
      const setup = async (childCtx: Context, child: Agent): Promise<void> => {
        // Only fresh creation appends the descriptor and delegated policy after
        // the inherited marker; a cold resume replays those persisted events.
        if (inputs.composition.agentPreset !== undefined) {
          await applyChildComposition(childCtx, create?.parent, inputs.composition)
        }
        if (create !== undefined) {
          if (inputs.composition.agentPreset !== undefined) {
            child.session.append('agent-preset/selected', { agentPreset: inputs.composition.agentPreset })
          }
          child.session.append('subagent/descriptor', create.descriptor)
          if (inputs.worktree?.baseMode === 'working-tree' && inputs.worktree.seedCommit !== undefined) {
            child.session.append('subagent/worktree-seed', {
              seedCommit: inputs.worktree.seedCommit,
              includedDirtyFiles: inputs.worktree.includedDirtyFiles ?? 0,
              includedDirtyBytes: inputs.worktree.includedDirtyBytes ?? 0,
            })
          }
          child.session.append('model/selection', create.initialModel)
          appendDelegatedPolicyOverrides(child.session, create.delegatedPolicies)
          const workingDirectory = childCtx.get('workingDirectory')
          if (workingDirectory === undefined) {
            throw new SubagentError('local subagents require the working-directory service', 'WORKING_DIRECTORY_UNAVAILABLE')
          }
          await workingDirectory.set(child, create.cwd, inputs.signal)
        }
        if (inputs.composition.agentPreset === undefined) await applyChildComposition(childCtx, create?.parent, inputs.composition)
        // Bind delegated approval inside setup (BEFORE agent publication, BEFORE
        // resumePendingInteraction on cold resume, and BEFORE initial prompt wake).
        if (inputs.maintenance !== true) {
          const setupDescriptor = create !== undefined ? create.descriptor : inputs.restoredDescriptor
          if (setupDescriptor?.mode === 'continuable' && setupDescriptor.delegatedApproval === true) {
            const approval = this.ctx.get('approval')
            const parentId = inputs.ancestors.at(-1)
            const parent = create?.parent ?? (parentId === undefined ? undefined : this.ctx.agents.get(parentId))
            if (approval !== undefined && parent !== undefined && child.session.header.parentSession === parent.id) {
              if (approval.enableDelegatedRequests(child, parent)) {
                const label = setupDescriptor.label.trim() || agentAddress(inputs.path, child.id)
                releaseDelegatedApproval = approval.bindDelegatedRequester(child, {
                  owner: parent,
                  label,
                  validate: () => {
                    if (this.ctx.agents.get(parent.id) !== parent) return false
                    if (activationRef === undefined) return !inputs.signal.aborted
                    return this.resident.get(childId) === activationRef && activationRef.closing === undefined
                  },
                })
                childCtx.effect(() => () => {
                  releaseDelegatedApproval?.()
                  releaseDelegatedApproval = undefined
                }, 'subagent: delegated approval route')
              }
            }
          }
        }
        const hasSeedContext = (inputs.worktree?.baseMode === 'working-tree' && inputs.worktree.seedCommit !== undefined)
          || hasWorkingTreeSeed(child.session.snapshotEvents(child.session.inheritedEventCount))
        if (hasSeedContext) {
          childCtx.systemPrompt.context({
            name: 'subagent:working-tree-seed',
            order: childCtx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
            required: true,
            interpolate: false,
            text: WORKING_TREE_SEED_CONTEXT,
          })
        }
        if (inputs.outputSchema !== undefined) {
          structured = attachStructuredRuntime(childCtx, inputs.outputSchema, () =>
            child.inbox.nextStep.length === 0
            && child.inbox.nextTurn.length === 0,
          )
        }
      }
      const agents = this.ownerCtx.agents
      const options = { agentOptions: inputs.agentOptions, signal: inputs.signal, setup }
      let handle: AgentHandle
      if (create === undefined) {
        handle = await agents.resume({ ...options, resumeSessionId: childId })
      } else if (forkAt === undefined || forkEvents === undefined) {
        handle = await agents.create({ ...options, sessionId: childId, meta: create.meta })
      } else {
        const inheritedEventCount = SessionLogOffset(forkAt + 1)
        handle = await agents.create({
          ...options,
          sessionId: childId,
          meta: { ...create.meta, isSeeded: true },
          seed: forkEvents.slice(0, inheritedEventCount),
          inheritedEventCount,
          parentSource: { sessionId: create.parent.id, endSeq: inheritedEventCount },
        })
      }

      resource = {
        kind: 'local',
        handle,
        output: new AssistantOutputFold(),
        work: undefined,
        outputFailure: undefined,
        workFailure: undefined,
        structured,
        failureAt: undefined,
        poke: Promise.withResolvers<void>(),
        omitClosingText: false,
        ...(releaseDelegatedApproval === undefined ? {} : { releaseDelegatedApproval }),
      }
    }
    const childId = resource.kind === 'local' ? resource.handle.agent.id : resource.run.id
    const descriptor = resource.kind === 'local'
      ? foldSubagentDescriptor(resource.handle.agent.session.snapshotEvents(resource.handle.agent.session.inheritedEventCount)) : undefined
    const activation: Activation = {
      admissionPolicy: descriptor?.mode === 'continuable' ? descriptor.admissionPolicy : undefined,
      releaseSlot,
      childId,
      runId: brandString<SubagentRunId>(randomUUID()),
      provider,
      ...resource,
      root,
      ancestors: inputs.ancestors,
      path: inputs.path,
      delivery: inputs.delivery ?? 'parent',
      ...(inputs.worktree === undefined ? {} : { worktree: inputs.worktree }),
      result: Promise.withResolvers<SubagentResult>(),
      closing: undefined,
      accepted: false,
      maintenance: inputs.kind === 'local' && inputs.maintenance === true,
    }
    if (activation.kind === 'local') activationRef = activation
    void activation.result.promise.catch(() => undefined)
    this.resident.set(childId, activation)
    try {
      this.assertAdmitting(root)
      inputs.signal.throwIfAborted()
      const wakeSettlement = (): void => { this.wake(activation) }
      if (activation.kind === 'local') {
        observeLocalFailure(activation, wakeSettlement)
        activation.handle.agent.ctx.on('agent/inbox/inserted', wakeSettlement)
        activation.handle.agent.ctx.on('agent/inbox/claimed', () => {
          // Claimed input means the closing text may report work the child's
          // last message to its parent did not.
          activation.omitClosingText = false
          wakeSettlement()
        })
        activation.handle.agent.ctx.on('agent/inbox/discarded', wakeSettlement)
        activation.handle.agent.ctx.on('agent/status', ({ status }) => {
          if (status === 'running') {
            this.clearParkedOnExplicitResume(activation.handle.agent)
          }
        })
        // A tool call logged after the message also voids it; logged calls
        // cannot be skipped by tool policy. `send_message` is not concurrency
        // safe, so a later call in its step is logged after it executes.
        activation.handle.agent.ctx.on('session/event', (_session, event) => {
          if (event.type === 'tool/call') activation.omitClosingText = false
          if (event.type === 'turn/start') {
            this.parkedSessions.delete(childId)
            queueMicrotask(() => {
              if (this.parkedSessions.has(childId)) return
              const live = this.resident.get(childId)
              if (live?.kind !== 'local' || live.handle.agent !== activation.handle.agent) return
              if (live.closing !== undefined || activation.handle.agent.ctx.fiber.state !== FiberState.ACTIVE) return
              if (!hasLatestParkedLogMarker(activation.handle.agent.session.snapshotEvents())) return
              try {
                activation.handle.agent.session.append('subagent/parked', { parked: false, reason: 'resumed', atMs: Date.now() })
              } catch (_error: unknown) {
                // Best-effort durable unpark; turn/start already marks the session unparked.
              }
            })
          }
        })
      }
      // Listeners may read the resident Agent or drain it immediately. Publish
      // after residency and inbox listeners, as the last rollback-protected step.
      if (!activation.maintenance) this.host.emitLifecycle('subagent/start', this.runInfo(activation), root)
    } catch (error: unknown) {
      /* v8 ignore next -- rollback failure must not mask the admission failure
       * that prevented this operation from returning an accepted message id. */
      await this.rollbackUnpublished(activation, error).catch(() => undefined)
      throw error
    }
    return activation
  }

  /** Identity shared by one residency epoch's start/end pair, including cold resumes. */
  private runInfo(activation: Activation): SubagentRunInfo {
    return {
      runId: activation.runId,
      provider: activation.provider,
      parentSessionId: activation.ancestors.at(-1) as SessionId,
      id: activation.childId,
      local: activation.kind === 'local',
    }
  }

  /** Record acceptance and begin settlement observation before returning the receipt. */
  private accept(activation: Activation): void {
    activation.accepted = true
    if (activation.kind === 'local') {
      this.watchLocalSettlement(activation)
    } else {
      const finish = (): Promise<void> => this.close(activation, () => this.finishDisposal(activation, false))
      void activation.run.result.then(finish, finish).catch((error: unknown) => { this.reportTeardownFailure(activation, error) })
    }
  }

  /** Release an Activation whose start edge was not published. */
  private rollbackUnpublished(activation: Activation, error: unknown): Promise<void> {
    return this.close(activation, async () => {
      try {
        if (activation.kind === 'local') {
          activation.releaseDelegatedApproval?.()
          activation.releaseDelegatedApproval = undefined
        }
        await (activation.kind === 'local' ? activation.handle.dispose() : activation.run.dispose())
        if (activation.worktree !== undefined) {
          await rollbackIsolatedSubagentWorktree(activation.worktree)
        }
      } finally {
        this.resident.delete(activation.childId)
        this.parkedSessions.delete(activation.childId)
        activation.releaseSlot()
        activation.result.reject(error)
      }
    })
  }

  /** Let a settlement watcher re-check residency after relevant state changes. */
  private wake(activation: Activation): void {
    if (activation.kind === 'external') return
    activation.poke.resolve()
    activation.poke = Promise.withResolvers<void>()
  }

  /** Follow one Activation to natural settlement. */
  private watchLocalSettlement(activation: LocalActivation): void {
    void (async () => {
      while (true) {
        const idleObservation = activation.poke
        await activation.handle.agent.whenIdle()
        if (activation.closing !== undefined) return
        const readiness = await this.locks.run(activation.childId, () => Promise.resolve(
          this.settlementState(activation, idleObservation),
        ))
        if (readiness === 'closed') return
        if (readiness === 'retry') continue
        if (readiness === 'wait') {
          await idleObservation.promise
          continue
        }

        const finalSeq = activation.handle.agent.session.seq
        await this.flushFinalState(activation)
        const attempt = await this.locks.run<SettlementAttempt>(activation.childId, () => {
          const state = this.settlementState(activation, idleObservation)
          if (state !== 'ready') return Promise.resolve(state)
          if (activation.handle.agent.session.seq !== finalSeq) {
            return Promise.resolve('retry')
          }
          let done!: Promise<void>
          try {
            void activation.handle.agent.runMaintenance(() => {
              done = this.close(activation, () => this.finishDisposal(activation, false))
              return Promise.resolve()
            })
          } catch (_error: unknown) {
            // Another activity already owns the Agent's idle phase.
            return Promise.resolve('retry')
          }
          return Promise.resolve({ done })
        })

        if (typeof attempt === 'string') {
          if (attempt === 'closed') return
          continue
        }
        try {
          await attempt.done
        } catch (error: unknown) {
          this.reportTeardownFailure(activation, error)
        }
        return
      }
    })()
  }

  /** Report disposal failure once after the natural settlement observer finishes. */
  private reportTeardownFailure(activation: Activation, error: unknown): void {
    this.ctx.logger.warn(`subagent "${activation.childId}" activation teardown failed: ${failureMessage(error)}`)
  }

  /** Check pending input before closing admission. */
  private settlementState(
    activation: LocalActivation,
    observation: PromiseWithResolvers<void>,
  ): SettlementState {
    if (activation.closing !== undefined) return 'closed'
    if (activation.poke !== observation) return 'retry'
    const inbox = activation.handle.agent.inbox
    if (activation.failureAt === undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) return 'wait'
    return 'ready'
  }

  /** Stop and release one instance without affecting its creation descendants. */
  private async finishDisposal(activation: Activation, stop: boolean): Promise<void> {
    this.wake(activation)
    if (activation.kind === 'local') {
      activation.releaseDelegatedApproval?.()
      activation.releaseDelegatedApproval = undefined
    }
    const { childId } = activation
    const failures: SubagentError[] = []
    let result: SubagentResult = { output: [], stopReason: 'error' }
    let resultFailure: { error: unknown } | undefined
    let externalDisposal: Promise<void> | undefined
    const child = activationAgent(activation)
    const detail = (error: unknown): string => child === undefined
      ? failureMessage(error)
      : errorChain(error)
    try {
      if (activation.kind === 'external') {
        if (stop) {
          activation.controller.abort({ kind: 'parent' })
          // Some backends settle their result only when disposal begins.
          externalDisposal = Promise.resolve().then(() => activation.run.dispose())
          void externalDisposal.catch(() => undefined)
        }
        result = await activation.run.result
      } else {
        if (stop) {
          activation.handle.agent.cancel({ kind: 'parent' })
          const idle = activation.handle.agent.whenIdle()
          await idle
          await this.flushFinalState(activation)
        }
        result = captureLocalResult(activation)
      }
    } catch (error: unknown) {
      resultFailure = { error }
      failures.push(new SubagentError(
        `subagent "${childId}" activation teardown failed: ${detail(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }
    try {
      if (activation.kind === 'local') await activation.handle.dispose()
      else await (externalDisposal ?? activation.run.dispose())
    } catch (error: unknown) {
      failures.push(new SubagentError(
        `subagent "${childId}" activation handle disposal failed: ${detail(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }

    if (activation.worktree !== undefined) {
      const worktreeOutcome = await finalizeIsolatedSubagentWorktree(activation.worktree)
      result = { ...result, worktree: worktreeOutcome }
    }

    let failure: SubagentError | undefined
    if (failures.length === 1) {
      failure = failures[0]
    } else if (failures.length > 1) {
      failure = new SubagentError(
        `subagent "${childId}" activation teardown failed at ${failures.length} boundaries: `
        + failures.map(item => detail(item)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: new AggregateError(failures) },
      )
    }
    if (failure !== undefined && result.stopReason === 'completed' && child !== undefined
      && (child.inbox.nextStep.length > 0 || child.inbox.nextTurn.length > 0)) {
      result = { ...result, stopReason: 'error' }
    }
    this.resident.delete(childId)
    this.parkedSessions.delete(childId)
    activation.releaseSlot()
    const terminal: SubagentResult = failure === undefined
      ? result
      : { output: [], stopReason: 'error', ...result.worktree === undefined ? {} : { worktree: result.worktree } }
    await this.notifySettlement(activation, result)
    // Publish terminal three-state brief envelope before `subagent/end` while respecting absorbing-final & needs_you guards.
    this.publishBrief({
      rootRunId: activation.root.id,
      runId: activation.runId,
      generation: 1,
      seq: this.briefs.nextSeq(activation.runId, 1),
      state: 'final',
      summary: summarizeBriefOutput(terminal),
      outcome: stopReasonToBriefOutcome(terminal.stopReason),
      ...(terminal.worktree === undefined ? {} : { disposition: terminal.worktree.status }),
    }, activation.root)
    // The sole end publication follows resource release and parent notification,
    // before result delivery.
    if (!activation.maintenance) {
      this.host.emitLifecycle('subagent/end', {
        ...this.runInfo(activation),
        stopReason: terminal.stopReason,
        ...terminal.output.length === 0 ? {} : { lastAssistantMessage: terminal.output },
      }, activation.root)
    }
    if (resultFailure === undefined) activation.result.resolve(result)
    else activation.result.reject(resultFailure.error)
    if (failure !== undefined) throw failure
  }

  /** Deliver the captured execution result to the durable direct parent after cleanup. */
  private async notifySettlement(activation: Activation, terminal: SubagentResult): Promise<void> {
    if (!activation.accepted || activation.delivery === 'caller') return
    try {
      const parentId = activation.ancestors.at(-1) as SessionId
      const parent = this.ctx.agents.get(parentId)
      if (parent === undefined || parent.ctx.fiber.state !== FiberState.ACTIVE
        || this.rootOf(parent) !== activation.root) return
      const message = createSettlementMessage(
        activation.childId, agentAddress(activation.path, activation.childId), terminal,
        activation.kind === 'local', activation.kind === 'local' && activation.omitClosingText, activation.runId,
      )
      if (this.isAgentParked(parent)) {
        // Durably parked parents stay halted across child settlements and must
        // neither wake nor hold resident activation slots open on parked notices.
        return
      }
      if (this.closingTeardownFor(parent) !== undefined) {
        parent.inject(message)
        return
      }
      if (activation.admissionPolicy !== undefined) {
        let admitted = false
        try {
          await this.host.admitContinuation(activation.admissionPolicy, { parent, childId: activation.childId, reason: 'settlement', settlement: { runId: activation.runId, ...terminal } })
          admitted = true
        } catch (_error: unknown) {
          // Managed stopped or unavailable owners retain the notice without waking.
        }
        if (!admitted || this.closingTeardownFor(parent) !== undefined) { parent.inject(message); return }
      }
      this.sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" settlement notice was not delivered to its parent: `
        + errorChain(error),
      )
    }
  }

  /** Request a best-effort final session flush before closing natural-settlement admission. */
  private async flushFinalState(activation: LocalActivation): Promise<void> {
    try {
      await activation.handle.agent.ctx.sessions.flush(activation.handle.agent.session)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" best-effort final session flush failed; `
        + `the persisted state may be unavailable or stale on resume: ${errorChain(error)}`,
      )
    }
  }

  /** Return capabilities bound to an exact activation instead of a future same-id instance. */
  private receipt(activation: Activation): SubagentActivation {
    return {
      childId: activation.childId,
      name: agentAddress(activation.path, activation.childId),
      result: activation.result.promise,
      dispose: () => this.dispose(activation),
    }
  }

  /** Serialize target restoration and inbox admission; closure is awaited outside the lock. */
  private async deliverToMember(
    root: Agent, childId: SessionId, content: ContentBlock[], options: ChildDeliveryOptions,
  ): Promise<MessageId> {
    while (true) {
      this.assertAdmitting(root)
      options.signal.throwIfAborted()
      const result = await this.locks.run(childId, async () => {
        if (childId === root.id) {
          if (contentHasImage(content)) await this.assertImageCapable(root, options.signal)
          options.signal.throwIfAborted()
          options.authorize?.()
          this.assertAdmitting(root)
          const message = createUserMessage({ content, source: options.source })
          this.sendWaking(root, message, options.delivery)
          options.onAccepted?.()
          return { messageId: message.id }
        }
        const activation = this.resident.get(childId)
        if (activation === undefined) {
          const restored = await this.restoreTarget(root, childId, options.signal)
          return { messageId: await this.submitMaterialized(restored, content, options, root) }
        }
        if (activation.root !== root) throw new SubagentError('target belongs to another subagent tree', 'UNAUTHORIZED')
        requireLocalActivation(activation)
        if (activation.closing === undefined && contentHasImage(content)) {
          await this.assertImageCapable(requireLocalActivation(activation).handle.agent, options.signal)
        }
        if (activation.closing !== undefined) return { closing: activation.closing }
        if (activation.admissionPolicy !== undefined) {
          const parent = this.ctx.agents.get(activation.ancestors.at(-1) as SessionId)
          if (parent === undefined) throw new SubagentError('managed child parent is unavailable', 'UNAUTHORIZED')
          await this.host.admitContinuation(activation.admissionPolicy, { parent, childId: activation.childId, reason: 'message' })
          options.signal.throwIfAborted()
        }
        const messageId = this.submitAdmitted(activation, content, options, root)
        return { messageId }
      })
      if ('messageId' in result) return result.messageId
      await Promise.allSettled([result.closing])
    }
  }

  /** Deliver the trusted host protocol only to the exact caller's direct child. */
  deliverHostPrompt(parent: Agent, childId: SessionId, content: ContentBlock[], source: MessageSource, signal: AbortSignal, delivery: SubagentDelivery): Promise<MessageId> {
    const root = this.rootOf(parent)
    const authorize = () => {
      if (this.ctx.agents.get(parent.id) !== parent
        || !this.host.catalogOf(parent.session).some(entry => entry.id === childId)) {
        throw new SubagentError('host delivery requires the exact live direct parent', 'UNAUTHORIZED')
      }
      this.assertAdmitting(parent)
    }
    authorize()
    return this.deliverToMember(root, childId, content, { source, signal, delivery, authorize })
  }

  /** Read continuation history, preserving cancellation and reporting unavailable storage. */
  private async observeContinuation(childId: SessionId, signal: AbortSignal): Promise<SessionObservation> {
    const query = this.requireSessionQuery()
    try {
      return await query.observeSession(childId, { signal })
    } catch (error: unknown) {
      signal.throwIfAborted()
      throw new SubagentError(`subagent "${childId}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
    }
  }

  /**
   * Reconstruct only the target under its subagent tree root; the caller owns
   * acceptance or rollback. A selection restores it for maintenance instead.
   * @param root - exact live subagent tree root that owns the child.
   * @param childId - durable continuable child Session id.
   * @param signal - cancellation through publication.
   * @param maintenanceSelection - choice being recorded; it also supplies the route of a child that has none.
   * @returns the published Activation.
   */
  private async restoreTarget(
    root: Agent, childId: SessionId, signal: AbortSignal, maintenanceSelection?: ModelSelection,
  ): Promise<Activation> {
    return this.trackStartup(root, signal, async (signal, bindAncestors) => {
      using source = await this.observeContinuation(childId, signal)
      this.assertAdmitting(root)
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const ownEvents = source.events.slice(source.inheritedEventCount)
      let descriptor: ReturnType<typeof foldSubagentDescriptor>
      try {
        descriptor = foldSubagentDescriptor(ownEvents)
      } catch (error: unknown) {
        throw new SubagentError(
          `subagent "${childId}" has a corrupt continuation descriptor and cannot be resumed; choose a different target`,
          'NOT_RESUMABLE',
          { cause: error },
        )
      }
      if (descriptor === undefined || descriptor.mode !== 'continuable') {
        throw new SubagentError(
          `subagent "${childId}" has no supported continuation state and cannot be resumed; choose a different target`,
          'NOT_RESUMABLE',
        )
      }
      const { ancestors, path } = await this.resolveCreationAncestry(source, signal, root)
      bindAncestors(ancestors)
      signal.throwIfAborted()
      // Releasing a maintenance restoration cancels queued input, so leave pending input to an execution.
      const pending = source.projections?.values.inbox
      if (maintenanceSelection !== undefined && pending !== undefined
        && pending['next-turn'].length + pending['next-step'].length > 0) {
        throw new SubagentError(
          `subagent "${childId}" has pending input; continue it before changing its model`,
          'CONTINUATION_UNAVAILABLE',
        )
      }
      const agentOptions = restorationOptions(descriptor, source.projections?.values.modelSelection?.next, maintenanceSelection)
      let activation: Activation
      try {
        const projectedPreset = source.projections?.values.agentPreset
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        if (projectedPreset === undefined && source.events.some(event => event.type === 'agent-preset/selected')) {
          throw new SubagentError(`subagent "${childId}" has no agent preset projection for restoration`, 'NOT_RESUMABLE')
        }
        const agentPreset = projectedPreset ?? source.header.agentPreset
        activation = await this.materialize({
          kind: 'local',
          childId,
          provider: descriptor.provider,
          root,
          ancestors,
          path,
          restoredDescriptor: descriptor,
          agentOptions,
          composition: {
            agentPreset: agentPreset ?? descriptor.agentPreset,
            persona: descriptor.persona,
            toolFilter: descriptor.toolFilter,
          },
          signal,
          maintenance: maintenanceSelection !== undefined,
        })
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (error instanceof SubagentError) throw error
        throw new SubagentError(`subagent "${childId}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
      }
      return activation
    })
  }

  /** Admit a materialized child, commit its creation fact, and release it on failure. */
  private async submitMaterialized(
    activation: Activation,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
    parent: Agent,
    commit?: () => void,
  ): Promise<MessageId> {
    try {
      if (contentHasImage(content)) {
        await this.assertImageCapable(requireLocalActivation(activation).handle.agent, options.signal)
        if (activation.closing !== undefined) {
          throw new SubagentError(`subagent "${activation.childId}" is closing`, 'ACTIVATION_CLOSING')
        }
      }
      if (activation.admissionPolicy !== undefined) {
        const creator = this.ctx.agents.get(activation.ancestors.at(-1) as SessionId)
        if (creator === undefined) throw new SubagentError('managed child parent is unavailable', 'UNAUTHORIZED')
        await this.host.admitContinuation(activation.admissionPolicy, { parent: creator, childId: activation.childId, reason: commit === undefined ? 'message' : 'start' })
        options.signal.throwIfAborted()
      }
      const messageId = this.submitAdmitted(activation, content, options, parent)
      commit?.()
      this.accept(activation)
      return messageId
    } catch (error: unknown) {
      try {
        await this.dispose(activation)
      } catch (cleanupError: unknown) {
        this.ctx.logger.warn(
          `subagent continuation: disposal after admission or catalog append failure also failed: ${String(cleanupError)}`,
        )
      }
      throw error
    }
  }

  /** Build and submit one message across the final synchronous admission cutoff. */
  private submitAdmitted(
    activation: Activation,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
    parent: Agent,
  ): MessageId {
    const message = createUserMessage({ content, source: options.source })
    options.signal.throwIfAborted()
    options.authorize?.()
    this.assertAdmitting(parent)
    try {
      this.deliver(activation, message, options.delivery)
      if (activation.kind === 'local') {
        this.clearParkedOnExplicitResume(activation.handle.agent)
      }
    } finally {
      this.wake(activation)
    }
    options.onAccepted?.()
    return message.id
  }

  /** Refuse image content for the selection held through inbox admission. */
  private async assertImageCapable(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<void> {
    const selection = agent.model.current()
    if (selection === undefined) return
    const { provider, model } = selection
    const llm = this.ctx.get('llm')
    /* v8 ignore next -- without an LLM registry, delivery defers to projection. */
    if (llm === undefined) return
    const info = await llm.resolveModelInfo(provider, model, signal)
    const vision = this.ctx.get('visionFallback') as { configured(): boolean } | undefined
    if (info.inputModalities !== undefined && !info.inputModalities.includes('image') && vision?.configured() !== true) {
      throw new SubagentError(
        `Model "${model}" does not support image input.`,
        'MODEL_DOES_NOT_SUPPORT_IMAGES',
      )
    }
  }

  /** Resolve the persistence service continuable children require, or fail loud. */
  private requirePersistence(): SessionPersistence {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new SubagentError(
        'continuable subagents require session persistence (load a dsh-session-persistence backend)',
        'PERSISTENCE_UNAVAILABLE',
      )
    }
    return persistence
  }

  /** Resolve the Session query service used for cold child observations. */
  private requireSessionQuery(): SessionQueryEngine {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) {
      throw new SubagentError(
        'continuable subagents require session query (load @deepseek-ai/dsh-session-query)',
        'CONTINUATION_UNAVAILABLE',
      )
    }
    return query
  }
}

export default SubagentManager
