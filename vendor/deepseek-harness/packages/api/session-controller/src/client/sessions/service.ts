/** Client catalog and source-labelled ownership of exact Session generations. */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { SessionSeq, type SessionId, type SessionOrigin } from '@deepseek-ai/dsh-session/types'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { SESSION_SEARCH_RESULT_LIMIT, type SessionExecutionTarget, type SessionPresentation } from '../../types.ts'
import type { SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection/types'
import {
  createSnapshotStore, notifySubscribers, type ObservableSnapshot, type SnapshotStore,
} from '@deepseek-ai/dsh-client-store'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionEventSource } from '../contract/events.ts'
import type { SessionFace } from '../contract/session.ts'
import type {
  AgentContext, ISessions, SessionReference, SessionRetainInfo, SessionRetainOptions, SessionTarget,
} from '../contract/sessions.ts'
import type { SessionReferenceSource, SessionRetainFacet } from '../index.ts'
import { createScope, scopeIdentityOf, scopeOf as scopeTagOf } from '../scope.ts'
import { EMPTY_RETAIN_INFO, heldFacets, shiftRetention } from './facets.ts'
import { SessionManager } from './manager.ts'
import type { SessionRemotes } from './remotes.ts'
import type { SessionListPhase, SessionSearchResultItem, SessionProjectionSnapshot } from './manager.ts'
import type { Session } from './session.ts'
import type { SessionListEntry } from './lineage.ts'

/** Session list row projected from the host list RPC plus live stream increments. */
export interface SessionSummary {
  id: SessionId
  /** Latest durable log-backed title, absent until the host projects one. */
  title?: string
  /** Human-facing label: durable title, project basename, then session id. */
  displayTitle: string
  /** Persistent plugin-owned navigation metadata, not a permission. */
  presentation?: SessionPresentation
  cwd?: string
  parentId?: SessionId
  /** Coarse durable origin for navigation filtering; not a continuation capability. */
  origin?: SessionOrigin
  /** Format classification supplied by the Host list, when available. */
  formatStatus?: SessionListEntry['formatStatus']
  /** Host running state for `ids` members; a display fallback for other rows. */
  running: boolean
  /** Local ownership counts; Host metadata refreshes cannot overwrite them. */
  readonly retainedBy: SessionRetainInfo['retainedBy']
  /**
   * New Session presentation and reuse eligibility, derived from the Host
   * summary, `sessionListMetadata`, and client acceptance/running observations.
   * New Session and Workspace reconnection may reuse a blank in the same workspace. Filtering
   * stays with the consumer: the store carries every row, while the Workspace
   * browser shows only the selected blank entry.
   */
  blank: boolean
  updatedAt: number
  /**
   * The row's summary projection values retained by the object layer, never the
   * full projection set. A connected Session's store may hold more values from
   * its control/follow baseline; those are outside the list contract.
   */
  projectionValues?: Readonly<Partial<SessionProjectionSummaryValues>>
  /** Cloud execution target metadata preserved across list projections. */
  targetMode?: string
  targetDeviceId?: string
  executionTarget?: SessionExecutionTarget
  clientSessionKey?: string
  target?: SessionExecutionTarget
  backend?: 'local' | 'cloud'
  spaceId?: string
  cloudState?: string
  placementEpoch?: number
  shareSource?: 'live-peer' | 'cloud-sandbox' | string
  originMachineId?: string
  originDeviceId?: string
  originHostName?: string
  originPlatform?: string
  isScratch?: boolean
  scratchCwd?: string
}

export { sessionWorkingDirectory } from './directories.ts'

/** Catalog metadata and local source counts; catalog membership owns no Client generation. */
export interface SessionListState {
  /** Host list order; every id has a matching byId row in the same snapshot. */
  ids: SessionId[]
  /** Host/catalog rows plus retained subagent fallbacks; only `ids` expresses Host-list membership. */
  byId: Record<SessionId, SessionSummary>
  /** Arrival lifecycle projected 1:1 from the manager snapshot (see SessionListPhase): empty-with-ready means "truly no sessions". */
  phase: SessionListPhase
  /** Shared projection values and explicit-read state, including unopened Sessions. */
  projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>
}

/** Structured session-create failure. */
export class SessionCreateError extends Error {
  override readonly name = 'SessionCreateError'

  /**
   * @param rpcError - Host business or folded transport error.
   * @param requestedSessionId - caller-preallocated id used for later stream/list reconciliation.
   */
  constructor(
    readonly rpcError: RemoteFailure,
    readonly requestedSessionId: SessionId | undefined,
  ) {
    super(`session create failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Structured session-fork failure. */
export class SessionForkError extends Error {
  override readonly name = 'SessionForkError'

  /**
   * @param rpcError - Host business or folded transport error.
   * @param sourceSessionId - the session the fork was cut from.
   */
  constructor(
    readonly rpcError: RemoteFailure,
    readonly sourceSessionId: SessionId,
  ) {
    super(`session fork failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Structured session-delete failure. */
export class SessionDeleteError extends Error {
  override readonly name = 'SessionDeleteError'

  /**
   * @param rpcError - Host business or folded transport error.
   * @param sessionId - archived root the delete named.
   */
  constructor(
    readonly rpcError: RemoteFailure,
    readonly sessionId: SessionId,
  ) {
    super(`session delete failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Identity-stable logical binding for one materialized Client Session. */
export interface SessionBinding {
  readonly sessionId: SessionId
  /** The outward session face only — feature code never sees the concrete class. */
  readonly session: SessionFace
  /** Contiguous event window reserved for Conversation assembly. */
  readonly eventSource: SessionEventSource
  readonly ctx: AgentContext
}

// Scope primitives live in ../scope.ts (the client mirror of host
// dsh-scope, keyed by Agent identity); re-exported here so existing
// consumers keep their import site.
export { scopeOf } from '../scope.ts'

/**
 * Display title projection: durable title, project directory basename, then
 * the raw id.
 */
function displayTitleOf(title: string | undefined, cwd: string | undefined, id: SessionId): string {
  if (title !== undefined) return title
  if (cwd !== undefined && cwd !== '') {
    const base = workspaceTitleOf(cwd)
    if (base !== '') return base
  }
  return id
}

/**
 * Increment the fork number until the candidate is not taken.
 * @param title - source session's durable title.
 * @param taken - durable titles of Host-listed sessions.
 * @returns the title assigned to the fork child.
 */
function increasedForkTitle(title: string, taken: ReadonlySet<string>): string {
  let next = incrementedTitle(title)
  while (taken.has(next)) next = incrementedTitle(next)
  return next
}

/**
 * Increment a trailing fork number while preserving its half-width or
 * full-width parentheses; an unnumbered title starts with ` (1)`.
 * @param title - title to increment.
 * @returns the title with the next fork number.
 */
function incrementedTitle(title: string): string {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
    return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  }
  const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) {
    return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
  }
  return `${title} (1)`
}

/**
 * Drop what no remaining reference keeps: the connection when none keeps it, otherwise the older window pages
 * when no facet computes over them any longer.
 */
function releaseConnectionWork(session: Session, before: SessionRetainInfo, after: SessionRetainInfo): void {
  if ((before.connectionCount ?? 0) > 0 && after.connectionCount === undefined) {
    void session.disconnect()
    return
  }
  if (before.retainedFacets !== undefined && after.retainedFacets === undefined) session.bufferOlder()
}

interface ScopeRecord {
  fiber: Fiber
  ctx: AgentContext
  binding: SessionBinding
  session: Session
  retention: SessionRetainInfo
  live: boolean
}

interface RetentionObserver {
  readonly source: ObservableSnapshot<SessionRetainInfo>
  readonly listeners: Set<() => void>
  published: SessionRetainInfo
}

/** A cancelled waiter releases only its own reference, not the shared opening. */
async function waitForOpen(opening: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return opening
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    if (signal.aborted) onAbort()
    await Promise.race([opening, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

class ClientSessionReference implements SessionReference {
  private released: AbortController | undefined
  private isReleased = false
  private readonly readiness = Promise.withResolvers<SessionBinding>()
  readonly ready = this.readiness.promise

  constructor(
    readonly sessionId: SessionId,
    private record: ScopeRecord | undefined,
    private releaseReference: (() => void) | undefined,
  ) {
    void this.ready.catch(() => {})
  }

  get binding(): SessionBinding {
    if (this.record === undefined || !this.record.live) throw new Error(`Session reference "${this.sessionId}" is released`)
    return this.record.binding
  }

  resolveImmediately(signal?: AbortSignal): void {
    try {
      signal?.throwIfAborted()
      if (this.isReleased) throw new Error(`Session reference "${this.sessionId}" is released`)
      this.readiness.resolve(this.binding)
    } catch (error: unknown) {
      this.readiness.reject(error)
    }
  }

  attachOpening(opening: Promise<void>, signal?: AbortSignal): void {
    const controller = this.released ??= new AbortController()
    if (this.isReleased && !controller.signal.aborted) {
      controller.abort(new Error(`Session reference "${this.sessionId}" is released`))
    }
    const waitSignal = signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, signal])
    void waitForOpen(opening, waitSignal).then(
      () => {
        try {
          waitSignal.throwIfAborted()
          this.readiness.resolve(this.binding)
        } catch (error: unknown) {
          this.readiness.reject(error)
        }
      },
      (error: unknown) => { this.readiness.reject(error) },
    )
  }

  release(): void {
    const reason = new Error(`Session reference "${this.sessionId}" is released`)
    const release = this.releaseReference
    this.isReleased = true
    this.released?.abort(reason)
    this.readiness.reject(reason)
    this.record = undefined
    this.releaseReference = undefined
    release?.()
  }

  [Symbol.dispose](): void {
    this.release()
  }
}

/** Host catalog and local reference allocator; view selection remains outside the Controller. */
export class ClientSessions implements ISessions {
  /**
   * The wire schema's own result bound, re-exposed for presentation plugins as
   * injected data. Not per-connection state: the `session.search` response
   * schema caps `items` at this constant, so every transport (fixture included)
   * reports the same number.
   */
  readonly searchResultLimit = SESSION_SEARCH_RESULT_LIMIT
  /** Catalog metadata and local reference-source projection. */
  readonly list: SnapshotStore<SessionListState>
  /** O(1) atomic identity of the Session currently holding a `mainView` reference. */
  readonly mainSessionId: ObservableSnapshot<SessionId | undefined>
  /** The object-layer instance cluster and frame dispatch entry. */
  private readonly manager: SessionManager
  private readonly scopes = new Map<SessionId, ScopeRecord>()
  /** Stable per-id sources retained for the Client root lifetime, including across generation replacement. */
  private readonly retainObservers = new Map<SessionId, RetentionObserver>()
  private readonly scopeDrops = new Set<Promise<void>>()
  private readonly mainViewIds = new Set<SessionId>()
  private mainSessionIdValue: SessionId | undefined
  private readonly mainSessionIdListeners = new Set<() => void>()
  private retentionTxDepth = 0
  private pendingListProjection = false
  private readonly pendingRetentionIds = new Set<SessionId>()
  private closed = false

  /**
   * @param ctx - client root context (scope fibers mount under it).
   * @param remote - generated Remote namespaces shared with every Session.
   */
  constructor(
    private readonly rootCtx: Context,
    remote: SessionRemotes,
  ) {
    this.manager = new SessionManager(remote)
    this.list = createSnapshotStore<SessionListState>({
      ids: [], byId: {}, phase: 'pending', projectionsBySession: {},
    })
    this.mainSessionId = {
      getSnapshot: () => this.mainSessionIdValue,
      subscribe: (listener) => {
        this.mainSessionIdListeners.add(listener)
        return () => { this.mainSessionIdListeners.delete(listener) }
      },
    }
    const disposeManagerProjection = this.manager.subscribe(() => { this.projectList() })
    rootCtx.effect(() => async () => {
      this.closed = true
      disposeManagerProjection()
      const scopes = [...this.scopes]
      this.scopes.clear()
      this.mainViewIds.clear()
      for (const [, record] of scopes) {
        record.live = false
        record.session.unbindScope()
      }
      const managerDisposal = this.manager.dispose()
      this.transactRetention(() => {
        for (const [id, record] of scopes) {
          this.startScopeDrop(id, record)
          this.publishRetention(id)
        }
      })
      await this.drainScopeDrops()
      await managerDisposal
    }, 'session-controller.client.sessions')
    rootCtx.reflect.provide('sessions', this, undefined)
  }

  transactRetention<T>(fn: () => T): T {
    this.retentionTxDepth += 1
    try {
      return fn()
    } finally {
      this.retentionTxDepth -= 1
      if (this.retentionTxDepth === 0) {
        this.flushRetentionTx()
      }
    }
  }

  retain(target: SessionTarget, options: SessionRetainOptions): SessionReference {
    const { source, signal, facets } = options
    const connected = options.connection !== false
    signal?.throwIfAborted()
    if (this.closed) throw new Error('Session Controller is disposed')
    const id = this.manager.resolveTarget(target)
    const reference = this.retainScope(id, source, heldFacets(facets), connected)
    try {
      if (!connected) {
        reference.resolveImmediately(signal)
      } else {
        const session = this.manager.get(id)
        if (session.getSnapshot().openState === 'open') {
          reference.resolveImmediately(signal)
        } else {
          reference.attachOpening(session.open(), signal)
        }
      }
      return reference
    } catch (error) {
      reference.release()
      throw error
    }
  }

  async using<T>(
    target: SessionTarget,
    options: SessionRetainOptions,
    operation: (reference: SessionReference) => T | Promise<T>,
  ): Promise<T> {
    const reference = this.retain(target, options)
    try {
      await reference.ready
      return await operation(reference)
    } finally {
      reference.release()
    }
  }

  retainInfo(id: SessionId): ObservableSnapshot<SessionRetainInfo> {
    let observer = this.retainObservers.get(id)
    if (observer === undefined) {
      const listeners = new Set<() => void>()
      observer = {
        listeners,
        published: this.retentionSnapshot(id),
        source: {
          getSnapshot: () => this.retentionSnapshot(id),
          subscribe: (listener) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
        },
      }
      this.retainObservers.set(id, observer)
    }
    return observer.source
  }

  /**
   * Resolve an already discovered direct-parent address without opening it.
   * Feature plugins use this to avoid Agent-bound RPCs in persisted child views.
   * @param id - possible addressed child id.
   * @returns A retained, catalog-derived, or unknown-mode listed address, without retaining a new selection or scope.
   */
  subagentAddress(id: SessionId): SubagentAddress | undefined {
    return this.manager.subagentAddress(id)
  }

  /**
   * Read projections without starting migration; retry failed or migration-deferred reads.
   * @param sessionId - Session to inspect without opening its conversation.
   */
  refreshProjections(sessionId: SessionId): Promise<void> {
    return this.manager.refreshProjections(sessionId)
  }

  /**
   * Refresh the real Session baseline, reusing an in-flight pull.
   * @returns completion of the current or newly started baseline pull.
   */
  refresh(): Promise<void> {
    return this.manager.refreshList()
  }

  /**
   * Search the Host's visible message-content index. Results stay
   * request-local; the list snapshot remains the metadata authority.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for a superseded search.
   * @returns bounded results or a business/transport error.
   */
  search(
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    return this.manager.search(query, signal)
  }

  /** Resolve the Host's advisory blank-identity check with its RemoteError intact. */
  async canReuseBlank(sessionId: SessionId, signal?: AbortSignal): Promise<boolean> {
    const result = await this.manager.canReuseBlank(sessionId, signal)
    if (!result.ok) throw result.error
    return result.value.reusable
  }

  /**
   * Apply one Session Controller live-control frame.
   * @param frame - baseline or live control replacement.
   */
  handleControlFrame(frame: Parameters<SessionManager['handleControlFrame']>[0]): void {
    this.manager.handleControlFrame(frame)
  }

  /**
   * Apply one remotely forwarded Session-list addition.
   * @param summary - current Host summary for the added Session.
   */
  handleSessionAdded(summary: Parameters<SessionManager['handleSessionAdded']>[0]): void {
    this.manager.handleSessionAdded(summary)
  }

  /**
   * Apply one remotely forwarded Session removal.
   * @param sessionId - removed Session identity.
   */
  handleSessionRemoved(sessionId: Parameters<SessionManager['handleSessionRemoved']>[0]): void {
    this.manager.handleSessionRemoved(sessionId)
  }

  /**
   * Apply one remotely forwarded durable Session destruction.
   * @param sessionId - deleted Session identity.
   */
  handleSessionDeleted(sessionId: Parameters<SessionManager['handleSessionDeleted']>[0]): void {
    this.manager.handleSessionDeleted(sessionId)
  }

  /**
   * Apply one remotely forwarded running-state change.
   * @param args - Session identity and current Agent running state.
   */
  handleSessionStatus(...args: Parameters<SessionManager['handleSessionStatus']>): void {
    this.manager.handleSessionStatus(...args)
  }

  /**
   * Apply one remotely forwarded list-activity change.
   * @param args - Session identity and durable activity timestamp.
   */
  handleSessionActivity(...args: Parameters<SessionManager['handleSessionActivity']>): void {
    this.manager.handleSessionActivity(...args)
  }

  /**
   * Apply one remotely forwarded Agent failure.
   * @param args - Session identity and caller-visible failure description.
   */
  handleSessionError(...args: Parameters<SessionManager['handleSessionError']>): void {
    this.manager.handleSessionError(...args)
  }

  /** Rebuild the Session baseline and every opened window after connection. */
  handleConnected(): void {
    this.manager.handleConnected()
  }

  /**
   * Authoritatively resolve or create one blank Session on the Host (`BlankSessionPort.ensureBlank`)
   * and hydrate its returned `ReadBaseline` immediately without a second opening follow.
   */
  async ensureBlank(
    opts: {
      readonly operationId?: string
      readonly workspaceId?: WorkspaceId
      readonly cwd?: string
      readonly noDirectory?: boolean
      readonly preferredSessionId?: SessionId
      readonly agentPreset?: string
    } = {},
    signal?: AbortSignal,
  ): Promise<{ readonly sessionId: SessionId; readonly reused: boolean; readonly agentPreset?: string }> {
    const result = await this.manager.ensureBlank(opts, signal)
    if (!result.ok) throw new SessionCreateError(result.error, opts.preferredSessionId)
    this.projectList()
    return result.value
  }

  /**
   * Create a Host Session and publish its catalog row before resolving.
   * Callers retain the returned identity before borrowing its binding.
   * @param opts - target workspace or directory, an optional blank Session to reuse, and an optional Agent preset.
   * @returns the created or reused session id.
   * @throws {SessionCreateError} with the requested id.
   */
  async create(opts: {
    workspaceId?: WorkspaceId
    cwd?: string
    sessionId?: SessionId
    agentPreset?: string
  } = {}): Promise<SessionId> {
    const result = await this.manager.create(opts)
    if (!result.ok) throw new SessionCreateError(result.error, opts.sessionId)
    this.projectList()
    return result.value.sessionId
  }

  /**
   * Fork a session from an exact inclusive prefix of the source (same
   * synchronous-addressability guarantee as {@link ClientSessions.create}:
   * on resolution the child is catalogued and may be explicitly retained).
   * @param opts - source session id, the optional exact inclusive boundary
   *   seq (a real event seq the caller already knows; a cut inside an open
   *   turn is balanced Host-side with synthetic closers, and omission selects
   *   the latest completed-turn prefix), and whether to increment an
   *   inherited durable title, skipping numbers Host-listed titles already use,
   *   before resolving, plus permission to start source migration and the child origin.
   *   `onCreated` also observes a child published before Workspace attachment failed.
   * @returns the child session id.
   * @throws {SessionForkError} with the source id.
   * @throws {Error} when a requested child-title rename fails after creation.
   */
  async fork(opts: {
    sessionId: SessionId
    atSeq?: number
    beforeSeq?: number
    increaseTitle?: boolean
    onCreated?: (childId: SessionId) => void
    allowMigration?: boolean
    workspaceId?: WorkspaceId
    cwd?: string
    agentPreset?: string | null
    origin?: 'side'
  }): Promise<SessionId> {
    const sourceTitle = opts.increaseTitle
      ? this.list.getSnapshot().byId[opts.sessionId]?.title
      : undefined
    const result = await this.manager.fork({
      sessionId: opts.sessionId,
      ...(opts.atSeq === undefined ? {} : { atSeq: SessionSeq(opts.atSeq) }),
      ...(opts.beforeSeq === undefined ? {} : { beforeSeq: SessionSeq(opts.beforeSeq) }),
      ...(opts.allowMigration === undefined ? {} : { allowMigration: opts.allowMigration }),
      ...(opts.workspaceId === undefined ? {} : { workspaceId: opts.workspaceId }),
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.agentPreset === undefined ? {} : { agentPreset: opts.agentPreset }),
      ...(opts.origin === undefined ? {} : { origin: opts.origin }),
    })
    if (!result.ok) {
      // A Workspace attachment failure still published the child, so the caller can open it.
      if (result.error.code === 'session/workspace-attach-failed') {
        this.projectList()
        opts.onCreated?.(result.error.details.sessionId)
      }
      throw new SessionForkError(result.error, opts.sessionId)
    }
    this.projectList()
    const childId = result.value.sessionId
    opts.onCreated?.(childId)
    if (sourceTitle !== undefined) {
      const list = this.list.getSnapshot()
      const taken = new Set(list.ids.flatMap(id => list.byId[id]?.title ?? []))
      const renamed = await this.manager.rename(childId, increasedForkTitle(sourceTitle, taken))
      if (!renamed.ok) throw new Error(`fork child rename failed: ${renamed.error.code}: ${renamed.error.message}`)
    }
    return childId
  }

  /**
   * Destroy one archived Session log. On resolution deleted ids are gone from
   * the list store.
   * @param sessionId - archived root.
   * @returns deleted identities and the Host archive-set echo.
   * @throws {SessionDeleteError} when the Host refuses or the carrier folds.
   */
  async delete(sessionId: SessionId): Promise<{
    deletedSessionIds: readonly SessionId[]
    archivedSessionIds: readonly SessionId[]
  }> {
    const result = await this.manager.delete(sessionId)
    if (!result.ok) throw new SessionDeleteError(result.error, sessionId)
    this.projectList()
    return result.value
  }

  /**
   * Borrow an already-retained Agent-scoped Context.
   * @param id - session id (the agent identity — 1:1 same axis).
   * @returns the scoped Context, or undefined without a retained generation.
   */
  scope(id: SessionId): AgentContext | undefined {
    return this.scopes.get(id)?.ctx
  }

  /**
   * Retain a validated Gateway identity synchronously, without history or catalog I/O.
   * @param id - Host-projected Session identity, possibly not yet catalogued.
   * @returns a Gateway-source reference owned by the invocation.
   */
  retainAgentScope(id: SessionId): SessionReference {
    if (this.closed) throw new Error('Session Controller is disposed')
    return this.retainScope(id, 'gateway', [], false)
  }

  /**
   * Read the Agent scope tag off a context. Service-method boundary: fetch
   * bundles must reach scope resolution through ctx.sessions — a cross-bundle
   * value import of the standalone helper would inline a second module
   * instance whose private tag Symbol never matches.
   * @param ctx - any client context.
   * @returns the session id, or undefined on root contexts.
   */
  scopeOf(ctx: Context): SessionId | undefined {
    return scopeTagOf(ctx)
  }

  /**
   * Resolve the business Session behind an Agent-scoped context — the one
   * hop every scoped consumer (event listeners, per-session controllers)
   * takes from ctx-space into object-space (the client mirror of host
   * `agent.session`). Same service-method boundary as
   * {@link ClientSessions.scopeOf}.
   * @param ctx - an Agent-scoped context.
   * @returns the matching live Session, or undefined for an untagged or ended generation.
   */
  sessionOf(ctx: Context): SessionFace | undefined {
    const id = scopeTagOf(ctx)
    if (id === undefined) return undefined
    const record = this.scopes.get(id)
    return record !== undefined && scopeIdentityOf(record.ctx) === scopeIdentityOf(ctx)
      ? record.binding.session
      : undefined
  }

  /**
   * Borrow an already-retained binding without extending its lifetime.
   * @param id - Session identity.
   * @returns the live binding, or undefined without a retained generation.
   */
  binding(id: SessionId): SessionBinding | undefined {
    return this.scopes.get(id)?.binding
  }

  private retainScope(
    id: SessionId,
    source: SessionReferenceSource,
    facets: readonly SessionRetainFacet[],
    connected: boolean,
  ): ClientSessionReference {
    const record = this.scopes.get(id) ?? this.materializeScope(id)
    const use = { source, facets, connected }
    record.retention = shiftRetention(record.retention, use, 1)
    this.updateMainViewMembership(id, record.retention)
    const reference = new ClientSessionReference(id, record, () => {
      if (!record.live) return
      const before = record.retention
      record.retention = shiftRetention(before, use, -1)
      this.updateMainViewMembership(id, record.retention)
      if (record.retention.referenceCount === 0) {
        this.retireScope(id, record)
        return
      }
      this.publishRetention(id)
      releaseConnectionWork(record.session, before, record.retention)
    })
    if (this.list.getSnapshot().byId[id] === undefined && this.manager.subagentAddress(id) !== undefined) {
      this.pendingListProjection = true
    }
    this.publishRetention(id)
    return reference
  }

  private retentionSnapshot(id: SessionId): SessionRetainInfo {
    return this.scopes.get(id)?.retention ?? EMPTY_RETAIN_INFO
  }

  private updateMainViewMembership(id: SessionId, retention: SessionRetainInfo): void {
    const hasMain = (retention.retainedBy['mainView' as SessionReferenceSource] ?? 0) > 0
    if (hasMain) {
      // Re-insert so the most recently acquired mainView stays last if ever overlapped.
      this.mainViewIds.delete(id)
      this.mainViewIds.add(id)
    } else {
      this.mainViewIds.delete(id)
    }
  }

  private computeMainSessionId(): SessionId | undefined {
    let latest: SessionId | undefined
    for (const id of this.mainViewIds) latest = id
    return latest
  }

  private publishRetention(id: SessionId): void {
    this.pendingRetentionIds.add(id)
    if (this.retentionTxDepth === 0) {
      this.flushRetentionTx()
    }
  }

  private flushRetentionTx(): void {
    while (this.pendingListProjection || this.pendingRetentionIds.size > 0
      || this.computeMainSessionId() !== this.mainSessionIdValue) {
      const needsProjection = this.pendingListProjection
      const dirtyIds = this.pendingRetentionIds.size > 0 ? [...this.pendingRetentionIds] : []
      this.pendingListProjection = false
      this.pendingRetentionIds.clear()

      const nextMainId = this.computeMainSessionId()
      const mainChanged = nextMainId !== this.mainSessionIdValue
      this.mainSessionIdValue = nextMainId

      if (needsProjection) {
        this.projectListNow()
      } else if (dirtyIds.length > 0) {
        const state = this.list.getSnapshot()
        let nextById: Record<SessionId, SessionSummary> | undefined
        for (const id of dirtyIds) {
          const row = state.byId[id]
          if (row === undefined) continue
          const retainedBy = this.retentionSnapshot(id).retainedBy
          if (row.retainedBy === retainedBy) continue
          nextById ??= { ...state.byId }
          nextById[id] = { ...row, retainedBy }
        }
        if (nextById !== undefined) {
          this.list.set({ ...state, byId: nextById })
        }
      }

      for (const id of dirtyIds) {
        const observer = this.retainObservers.get(id)
        if (observer === undefined) continue
        const snapshot = this.retentionSnapshot(id)
        if (observer.published === snapshot) continue
        observer.published = snapshot
        notifySubscribers(observer.listeners, '[session-controller] reference sources')
      }

      if (mainChanged) {
        notifySubscribers(this.mainSessionIdListeners, '[session-controller] mainSessionId')
      }
    }
  }

  private retireScope(id: SessionId, record: ScopeRecord, disposeFiber = true): void {
    if (!record.live) return
    record.live = false
    if (this.scopes.get(id) === record) this.scopes.delete(id)
    this.mainViewIds.delete(id)
    record.session.unbindScope()
    const sessionDisposal = this.manager.drop(id, record.session)
    this.pendingListProjection = true
    this.publishRetention(id)
    this.startScopeDrop(id, record, disposeFiber, sessionDisposal)
  }

  /** Materialize one scope after its caller establishes that the id may be addressed. */
  private materializeScope(id: SessionId): ScopeRecord {
    const { fiber, ctx } = createScope(this.rootCtx, id)
    const session = this.manager.get(id)
    // The Session owns its scoped dispatch point (host Agent.loopCtx mirror);
    // mint and bind are one step so a live scope record implies a bound actx.
    session.bindScope(ctx)
    const binding: SessionBinding = { sessionId: id, session, eventSource: session.eventSource, ctx }
    const record: ScopeRecord = {
      fiber,
      ctx,
      binding,
      session,
      retention: EMPTY_RETAIN_INFO,
      live: true,
    }
    this.scopes.set(id, record)
    ctx.effect(() => () => { this.retireScope(id, record, false) }, 'session-controller: exact generation')
    return record
  }

  /** Project the manager's list snapshot into the store (title derivation is display-only). */
  private projectList(): void {
    if (this.retentionTxDepth > 0) {
      this.pendingListProjection = true
      return
    }
    this.projectListNow()
  }

  private projectListNow(): void {
    const previousById = this.list.getSnapshot().byId
    const {
      items, phase, projectionsBySession,
    } = this.manager.getListSnapshot()
    const ids: SessionId[] = []
    const byId: Record<SessionId, SessionSummary> = {}
    for (const entry of items) {
      const presentation = entry.projectionValues?.sessionListMetadata?.presentation ?? entry.presentation
      ids.push(entry.sessionId)
      byId[entry.sessionId] = {
        id: entry.sessionId,
        displayTitle: presentation?.title ?? displayTitleOf(entry.title, entry.cwd, entry.sessionId),
        ...(presentation === undefined ? {} : { presentation }),
        running: entry.running,
        retainedBy: this.retentionSnapshot(entry.sessionId).retainedBy,
        blank: entry.blank,
        updatedAt: entry.updatedAt,
        formatStatus: entry.formatStatus,
        ...(entry.projectionValues === undefined
          ? {}
          : { projectionValues: entry.projectionValues }),
        ...(presentation !== undefined ? { title: presentation.title } : entry.title !== undefined ? { title: entry.title } : {}),
        ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
        ...(entry.parentSessionId !== undefined ? { parentId: entry.parentSessionId } : {}),
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        ...(entry.targetMode !== undefined ? { targetMode: entry.targetMode } : {}),
        ...(entry.targetDeviceId !== undefined ? { targetDeviceId: entry.targetDeviceId } : {}),
        ...(entry.executionTarget !== undefined ? { executionTarget: entry.executionTarget } : {}),
        ...(entry.clientSessionKey !== undefined ? { clientSessionKey: entry.clientSessionKey } : {}),
        ...(entry.target !== undefined ? { target: entry.target } : {}),
        ...(entry.backend !== undefined ? { backend: entry.backend } : {}),
        ...(entry.spaceId !== undefined ? { spaceId: entry.spaceId } : {}),
        ...(entry.cloudState !== undefined ? { cloudState: entry.cloudState } : {}),
        ...(entry.placementEpoch !== undefined ? { placementEpoch: entry.placementEpoch } : {}),
        ...(entry.shareSource !== undefined ? { shareSource: entry.shareSource } : {}),
        ...(entry.originMachineId !== undefined ? { originMachineId: entry.originMachineId } : {}),
        ...(entry.originDeviceId !== undefined ? { originDeviceId: entry.originDeviceId } : {}),
        ...(entry.originHostName !== undefined ? { originHostName: entry.originHostName } : {}),
        ...(entry.originPlatform !== undefined ? { originPlatform: entry.originPlatform } : {}),
        ...(entry.isScratch !== undefined ? { isScratch: entry.isScratch } : {}),
        ...(entry.scratchCwd !== undefined ? { scratchCwd: entry.scratchCwd } : {}),
      }
    }
    for (const [parentId, projection] of Object.entries(projectionsBySession)) {
      for (const child of projection.values.subagentCatalog ?? []) {
        if (child.mode === 'external') continue
        const childId = child.id
        const summary = byId[childId]
        const projectionValues = summary?.projectionValues ?? this.manager.projectionValues(childId)
        const projectedTitle = projectionValues?.title
        const title = typeof projectedTitle === 'string' && projectedTitle !== '' ? projectedTitle : undefined
        const displayTitle = title ?? child.label ?? childId
        if (summary === undefined) {
          byId[childId] = {
            id: childId, displayTitle, parentId: parentId as SessionId,
            origin: 'subagent', running: this.scopes.get(childId)?.session.getSnapshot().running ?? false, blank: false, updatedAt: 0,
            retainedBy: this.retentionSnapshot(childId).retainedBy,
            ...(projectionValues === undefined ? {} : { projectionValues }),
            ...(title === undefined ? {} : { title }),
          }
        } else if (summary.displayTitle !== displayTitle || summary.projectionValues !== projectionValues) {
          byId[childId] = {
            ...summary,
            displayTitle,
            ...(projectionValues === undefined ? {} : { projectionValues }),
          }
        }
      }
    }
    for (const [id, record] of this.scopes) {
      if (byId[id] !== undefined) continue
      const address = this.manager.subagentAddress(id)
      if (address === undefined) continue
      const previous = previousById[id]
      const snapshot = record.session.getSnapshot()
      const projectionValues = this.manager.projectionValues(id)
      const projectedTitle = projectionValues?.title
      const title = typeof projectedTitle === 'string' && projectedTitle !== '' ? projectedTitle : previous?.title
      byId[id] = {
        ...(previous ?? { id, displayTitle: id, updatedAt: 0 }),
        running: snapshot.running,
        retainedBy: record.retention.retainedBy,
        blank: snapshot.blank,
        parentId: address.parentSessionId,
        origin: 'subagent',
        ...(projectionValues === undefined ? {} : { projectionValues }),
        ...(title === undefined ? {} : { title, displayTitle: title }),
      }
    }
    this.list.set({ ids, byId, phase, projectionsBySession })
  }

  private startScopeDrop(
    id: SessionId,
    record: ScopeRecord,
    disposeFiber = true,
    sessionDisposal = this.manager.drop(id, record.session),
  ): void {
    const drop = this.dropScope(record, disposeFiber, sessionDisposal)
    this.scopeDrops.add(drop)
    void drop.then(
      () => { this.scopeDrops.delete(drop) },
      () => { this.scopeDrops.delete(drop) },
    )
  }

  private async drainScopeDrops(): Promise<void> {
    while (this.scopeDrops.size > 0) {
      await Promise.allSettled([...this.scopeDrops])
    }
  }

  /** Await the already-withdrawn Session and scoped cleanup to quiescence. */
  private async dropScope(
    record: ScopeRecord,
    disposeFiber: boolean,
    sessionDisposal: Promise<void>,
  ): Promise<void> {
    await Promise.allSettled([sessionDisposal, ...disposeFiber ? [record.fiber.dispose()] : []])
  }
}
