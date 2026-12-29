/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { scheduler } from 'node:timers/promises'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, type MessageSourceMap } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionInspection } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-commands'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  ApiSessionNotFound,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  inspectApiSession,
  type ApiSessionAgentResult,
} from './agent.ts'
import {
  BlankSessionCoordinator,
  blankOperationKey,
  canReuseBlankInspection,
  inspectAttachedSession,
  orderBlankCandidates,
  recordedBlankPreset,
} from './blank-reuse.ts'
import { assertSessionWritable, canReuseSession } from './placement.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { resolveSessionResource } from './session-resource.ts'
import { SessionControlController } from './control.ts'
import { ArchivedSessionDelete } from './delete-archived.ts'
import { HistoryController } from './history/controller.ts'
import { IdleSessionRelease } from './idle-release.ts'
import { SessionLifecycle } from './lifecycle.ts'
import { StateController } from './state/controller.ts'
import { WebController } from './web/controller.ts'
import { ApiSessionList } from './list.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { installMessageEdits } from './message-edit.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionVisualReplyRequest,
  SessionVisualReplyValue,
  SessionBlankReuseRequest,
  SessionBlankReuseValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionPresentationRequest,
  SessionPresentationValue,
  SessionDeleteRequest,
  SessionDeleteValue,
  SessionEnsureBlankRequest,
  SessionEnsureBlankValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionListRequest,
  SessionListValue,
  SessionEventsPage, SessionPageRequest, SessionEventFrame, SessionObserveEventRequest,
  SessionProjectionFrame, SessionStateRequest, SessionState, SessionWaitRequest, SessionWaitValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionReadFrame,
  SessionReadOpenRequest,
  SessionReadPage,
  SessionReadPageRequest,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
} from './types.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Stop plugin-owned background work before cancelling its public Agent.
     * @param payload.agent - the live public Agent about to be cancelled.
     * @param payload.request - the Session cancel request that triggered the cancellation.
     * @mode serial
     */
    'session/before-cancel'(payload: { agent: Agent; request: SessionCancelRequest }): Promise<void> | void
  }
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Moved to the `workspace-files` plugin; a value here fails configuration loading. */
  readonly nativeOpen?: never
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
  /**
   * Milliseconds an opened Session may stay unwatched and idle before its resident Agent is
   * released; reopening reloads it from persistence. `0` keeps every opened Session resident.
   */
  readonly idleReleaseMs?: number
  /** Most recently active idle Sessions kept resident regardless of {@link idleReleaseMs}. */
  readonly idleReleaseKeep?: number
}

/** Deployment policy after schema defaults have been applied. */
type ResolvedConfig = Config & {
  readonly listWorkSliceMs: number
  readonly idleReleaseMs: number
  readonly idleReleaseKeep: number
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'llm',
    'remoteAccess',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'typertGateway',
    'workspaceRegistry',
  ]

  static Config: z<Config, ResolvedConfig> = z.object({
    nativeOpen: z.never().description('Moved to the workspace-files plugin configuration.'),
    listWorkSliceMs: z.natural().min(1).default(16),
    idleReleaseMs: z.natural().default(300_000),
    idleReleaseKeep: z.natural().default(3),
  })

  private historyController!: HistoryController
  private stateController!: StateController
  private webController!: WebController

  private agents!: ApiSessionAgentController
  private commands!: SessionCommandController
  private controlState!: SessionControlController
  private listState!: ApiSessionList
  private lifecycle!: SessionLifecycle
  private archivedDelete!: ArchivedSessionDelete
  private readonly idleReleaseMs: number
  private readonly idleReleaseKeep: number
  private readonly listWorkSliceMs: number
  private readonly promotions = new Set<Promise<void>>()
  private readonly blankCoordinator = new BlankSessionCoordinator()
  private readonly warmupQueue: SessionId[] = []
  private readonly warmupQueued = new Set<SessionId>()
  private readonly warmupWarmed = new Set<SessionId>()
  private warmupAbort: AbortController | undefined
  private warmupRunning = false
  private warmupTimer: ReturnType<typeof setTimeout> | undefined
  private activeForegroundReads = 0

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - list-scheduling deployment policy.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sessionController', { namespace: 'session' })
    const resolved = SessionController.Config(config)
    this.listWorkSliceMs = resolved.listWorkSliceMs
    this.idleReleaseMs = resolved.idleReleaseMs
    this.idleReleaseKeep = resolved.idleReleaseKeep
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    installMessageEdits(ctx)
    this.lifecycle = new SessionLifecycle(ctx)
    const idleRelease = new IdleSessionRelease(ctx, this.lifecycle, {
      idleMs: this.idleReleaseMs,
      keep: this.idleReleaseKeep,
    })
    this.archivedDelete = new ArchivedSessionDelete(ctx, this.lifecycle)
    this.agents = new ApiSessionAgentController(ctx)
    this.agents.initialize()
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd())
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.effect(() => commandCtx.commands.registerReadScopeResolver(async (sessionId) => {
        const live = this.ctx.agents.get(sessionId)
        if (live !== undefined) return { scope: live }
        let agentPreset: string | undefined
        try {
          using observation = await this.ctx.sessionQuery.observeSession(sessionId)
          if (observation.header.cwd === undefined) {
            throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
          }
          if (hasApiSessionSubagentOwner({ header: observation.header })) {
            throw apiSessionSubagentOwnershipError(sessionId)
          }
          agentPreset = observation.projections?.values.agentPreset ?? observation.header.agentPreset ?? undefined
        } catch (error: unknown) {
          if (error instanceof RemoteError) throw error
          if (error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
            throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
          }
          throw new RemoteError(
            'gateway/internal',
            `session "${sessionId}" could not be inspected: ${String(error)}`,
            {},
          )
        }
        const presets = this.ctx.get('agentPresets')
        if (presets === undefined) return { scope: undefined }
        try {
          const lease = await presets.acquireScope(agentPreset)
          return {
            scope: lease.key,
            [Symbol.asyncDispose]: async () => { await lease[Symbol.asyncDispose]() },
          }
        } catch {
          return { scope: undefined }
        }
      }), 'session-controller: read-only command scope resolver')
    })
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.promotions])
    }, 'session-controller.promotions')
    // Assistant-stream observation must be live before the list read yields: an Agent's
    // opening frame arriving during that await would otherwise have no listener.
    this.historyController = new HistoryController(ctx)
    this.stateController = new StateController(ctx, this.historyController)
    this.warmupAbort = new AbortController()
    ctx.effect(() => () => {
      if (this.warmupTimer !== undefined) {
        clearTimeout(this.warmupTimer)
        this.warmupTimer = undefined
      }
      this.warmupAbort?.abort()
      this.warmupQueue.length = 0
      this.warmupQueued.clear()
    }, 'session-controller.readModelWarmup')
    this.webController = new WebController(ctx, this.historyController,
      (observation) => { this.promote(observation) },
      sessionId => idleRelease.watch(sessionId),
      (active) => { this.activeForegroundReads = Math.max(0, this.activeForegroundReads + (active ? 1 : -1)) },
    )
    this.listState = new ApiSessionList(ctx, this.listWorkSliceMs)
    await this.commands.initialize()
    ctx.fiber.assertActive()
    await this.listState.initialize()
    ctx.fiber.assertActive()
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      if (this.lifecycle.deletingIds.has(session.id)) return
      // An idle release keeps the Session listed; only its resident Agent went away.
      if (this.lifecycle.releasingIds.has(session.id)) {
        ctx.emit('api-session/added', { ...this.listState.summaryFor(session), agentAvailable: false, running: false })
        this.warmupWarmed.delete(session.id)
        this.scheduleReadModelWarmup([session.id])
        return
      }
      ctx.emit('api-session/removed', session.id)
    })
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.get(agent.id) === agent.session) {
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
      ctx.emit('api-session/activity', session.id, event.time)
    })
  }

  /**
   * Request background activation through the existing Session Agent controller.
   * @param observation - owned lease disposed by the background task; callers retain their own lease separately.
   */
  private promote(observation: SessionObservation): void {
    const sessionId = observation.header.id
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId, result.error.message)
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.add(task)
    void task.finally(() => { this.promotions.delete(task) })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Inspect one attached or persisted Session without activating its Agent.
   * @param sessionId - durable Session identity.
   * @param signal - optional caller cancellation for persistence reads.
   * @returns the current attached state or persisted header and event prefix.
   */
  inspect(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionInspection> {
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      return Promise.resolve({
        meta: attached.header,
        inheritedEventCount: attached.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        events: attached.snapshotEvents(),
      })
    }
    return inspectApiSession(this.ctx, sessionId, signal)
  }

  /**
   * Check one complete Session log for the narrow identity-reuse contract.
   * This is advisory and never reserves, activates, or mutates the Session.
   * @param request - durable Session identity to inspect.
   * @param signal - caller cancellation for the cold read.
   * @returns whether the identity remains an ordinary blank Session.
   * @throws {RemoteError} for cancellation and storage/inspection failures.
   */
  @Remote('blankReuse')
  async blankReuse(
    request: SessionBlankReuseRequest,
    signal: AbortSignal,
  ): Promise<SessionBlankReuseValue> {
    try {
      signal.throwIfAborted()
      let inspection = await this.inspect(request.sessionId, signal)
      signal.throwIfAborted()
      // A cold read can race a caller attaching the Session. Prefer the live
      // snapshot at the decision point so a stale persisted prefix cannot make
      // a newly attached, non-blank Session reusable.
      const attached = this.ctx.sessions.get(request.sessionId)
      if (attached !== undefined) inspection = inspectAttachedSession(attached)
      signal.throwIfAborted()
      return { reusable: canReuseSession(this.ctx, request.sessionId) && canReuseBlankInspection(inspection) }
    } catch (error: unknown) {
      if (signal.aborted) {
        throw new RemoteError('gateway/cancelled', 'session blank reuse was aborted', {}, { cause: error })
      }
      if (error instanceof ApiSessionNotFound) return { reusable: false }
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        `session blank reuse inspection failed: ${error instanceof Error ? error.message : String(error)}`,
        {},
        { cause: error },
      )
    }
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    const items = await this.listState.list(signal)
    const allowed = items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId }))
    const coldIds = allowed
      .filter(item => !item.agentAvailable && !item.blank && item.formatStatus !== 'migration-required')
      .slice(0, 16)
      .map(item => item.sessionId)
    if (coldIds.length > 0) this.scheduleReadModelWarmup(coldIds)
    return { items: allowed }
  }

  /**
   * Non-blocking, interruptible background Versioned Read Model + deterministic projection checkpoint
   * warmer for recent cold Sessions. Pauses whenever a foreground `readOpen` is active and cancels
   * immediately on service disposal. Only activates when an indexed JSONL persistence backend is mounted.
   */
  private scheduleReadModelWarmup(sessionIds: readonly SessionId[]): void {
    const persistence = this.ctx.get('sessionPersistence') as { readonly ensureReadModel?: unknown } | undefined
    if (typeof persistence?.ensureReadModel !== 'function') return
    if (this.warmupAbort?.signal.aborted === true) return
    let added = false
    for (const id of sessionIds) {
      if (this.warmupWarmed.has(id) || this.warmupQueued.has(id)) continue
      if (this.ctx.sessions.get(id) !== undefined) continue
      this.warmupQueued.add(id)
      this.warmupQueue.push(id)
      added = true
    }
    if (!added || this.warmupRunning || this.warmupTimer !== undefined) return
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = undefined
      void this.drainReadModelWarmup()
    }, 60)
  }

  private async drainReadModelWarmup(): Promise<void> {
    if (this.warmupRunning) return
    const signal = this.warmupAbort?.signal
    if (signal === undefined || signal.aborted) return
    this.warmupRunning = true
    try {
      while (!signal.aborted && this.warmupQueue.length > 0) {
        if (this.activeForegroundReads > 0) {
          await new Promise<void>(resolve => { setTimeout(resolve, 40) })
          continue
        }
        const id = this.warmupQueue.shift()!
        this.warmupQueued.delete(id)
        if (this.warmupWarmed.has(id) || this.ctx.sessions.get(id) !== undefined) continue
        try {
          await this.ctx.sessionQuery.warmReadModel(id, signal)
          this.warmupWarmed.add(id)
        } catch {
          // Best-effort background warmup; never surface failures.
        }
        if (!signal.aborted && this.warmupQueue.length > 0) {
          await scheduler.yield()
        }
      }
    } finally {
      this.warmupRunning = false
    }
  }

  /** Forward requests from desktop plugins built against the original session API. */
  @Remote('modelCatalog')
  modelCatalog(): Promise<ModelCatalog> {
    const modelController = this.ctx.get('modelController')
    if (!modelController) throw new RemoteError('gateway/internal', 'The model catalog is unavailable.', {})
    return modelController.catalog()
  }

  /**
   * Search visible Session content without resuming an Agent. A non-owner
   * receives only the hits whose Session `allows()` admits; `hasMore`
   * describes the bounded result before that filtering.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const result = await this.listState.search(request.query, signal)
    return { ...result, items: result.items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  @Remote('create')
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Single authoritative Host entry point (`BlankSessionPort.ensureBlank`) for resolving
   * or creating an ordinary blank Session in a Workspace, explicit directory, or Host scratch
   * no-directory location, returning its {@link SessionReadBaseline} in the same receipt.
   * @param request - location, optional idempotency `operationId`, advisory candidate hint, and preset.
   * @param signal - caller cancellation.
   * @returns authoritative Session descriptor, reuse flag, and immediate bounded ReadBaseline.
   */
  @Remote('ensureBlank')
  async ensureBlank(
    request: SessionEnsureBlankRequest,
    signal: AbortSignal,
  ): Promise<SessionEnsureBlankValue> {
    signal.throwIfAborted()
    const locationFlags = [
      request.workspaceId !== undefined,
      request.cwd !== undefined,
      request.noDirectory === true,
    ].filter(Boolean).length
    if (locationFlags > 1) {
      throw new RemoteError(
        'gateway/bad-request',
        'session.ensureBlank accepts at most one of workspaceId, cwd, or noDirectory',
        {},
      )
    }

    const workspace = request.workspaceId === undefined
      ? undefined
      : this.ctx.workspaceRegistry.get(request.workspaceId)
    if (request.workspaceId !== undefined && workspace === undefined) {
      throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
        workspaceId: request.workspaceId,
      })
    }

    const scratchCwd = (this.ctx.get('workspaceController' as never) as { readonly scratchCwd?: string } | undefined)?.scratchCwd
    const targetCwd = workspace !== undefined
      ? workspace.path
      : request.noDirectory === true
        ? (scratchCwd ?? process.cwd())
        : (request.cwd ?? scratchCwd ?? process.cwd())
    const locationKey = workspace !== undefined
      ? `ws:${workspace.id}`
      : request.noDirectory === true
        ? `nodir:${targetCwd}`
        : `cwd:${targetCwd}`
    // A completed receipt contains session data and belongs only to the calling peer.
    const caller = this.ctx.invocation?.peer.id
    const opKey = blankOperationKey(request.operationId, locationKey, request.agentPreset, caller)

    return this.blankCoordinator.run(opKey, locationKey, async () => {
      signal.throwIfAborted()
      const archived = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
      let candidateIds: SessionId[]
      if (workspace !== undefined) {
        candidateIds = orderBlankCandidates(
          request.preferredSessionId !== undefined && workspace.sessionIds.includes(request.preferredSessionId)
            ? request.preferredSessionId
            : undefined,
          workspace.sessionIds,
        )
      } else {
        const listed = await this.listState.list(signal)
        signal.throwIfAborted()
        const allWorkspaceMembers = request.noDirectory === true
          ? new Set(this.ctx.workspaceRegistry.list().flatMap(item => item.sessionIds))
          : new Set<SessionId>()
        const matchingIds = listed
          .filter(item =>
            item.blank
            && !item.running
            && item.cwd === targetCwd
            && item.origin === undefined
            && item.parentSessionId === undefined
            && item.presentation === undefined
            && !archived.has(item.sessionId)
            && !allWorkspaceMembers.has(item.sessionId)
            && this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId }),
          )
          .map(item => item.sessionId)
        candidateIds = orderBlankCandidates(request.preferredSessionId, matchingIds)
      }

      const targetPreset = request.agentPreset ?? this.ctx.get('agentPresets')?.defaultId
      let chosenCandidate: SessionId | undefined
      let fallback: SessionId | undefined
      for (const id of candidateIds) {
        signal.throwIfAborted()
        if (archived.has(id)) continue
        if (!this.ctx.remoteAccess.allows({ kind: 'session', id })) continue
        if (workspace !== undefined && !workspace.sessionIds.includes(id)) continue
        if (request.noDirectory === true
          && this.ctx.workspaceRegistry.list().some(item => item.sessionIds.includes(id))) continue

        // Skip candidates running an active Agent turn
        if (this.ctx.agents.get(id)?.status === 'running') continue

        let inspection: SessionInspection | undefined
        try {
          const attached = this.ctx.sessions.get(id)
          inspection = attached !== undefined
            ? inspectAttachedSession(attached)
            : await this.inspect(id, signal)
        } catch (error: unknown) {
          if (signal.aborted) {
            throw new RemoteError('gateway/cancelled', 'session ensureBlank was aborted', {}, { cause: error })
          }
          if (error instanceof ApiSessionNotFound) continue
          continue
        }
        // A cold lookup may have raced a newly attached Session or a lease handoff.
        const live = this.ctx.sessions.get(id)
        if (live !== undefined) inspection = inspectAttachedSession(live)
        if (inspection.meta.cwd !== targetCwd || !canReuseSession(this.ctx, id)) continue
        if (!canReuseBlankInspection(inspection)) continue
        const existingPreset = recordedBlankPreset(inspection)
        // A draft belongs to its Session identity. Prefer the matching preset
        // even if an unrelated draft was touched more recently.
        if (id === request.preferredSessionId || existingPreset === targetPreset) {
          chosenCandidate = id
          break
        }
        // The default may have changed since a sole draft was created.
        // An explicit preset must never adopt another preset's draft.
        if (request.agentPreset === undefined || existingPreset === undefined) fallback ??= id
      }

      signal.throwIfAborted()
      chosenCandidate ??= fallback
      const created = await this.commands.create({
        ...(workspace !== undefined ? { workspaceId: workspace.id } : { cwd: targetCwd }),
        ...(chosenCandidate === undefined ? {} : { sessionId: chosenCandidate }),
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      })

      const sessionId = created.sessionId
      const reused = chosenCandidate !== undefined && sessionId === chosenCandidate
      const liveSession = this.ctx.sessions.get(sessionId)
      const summary = liveSession !== undefined
        ? this.listState.summaryFor(liveSession)
        : {
          sessionId,
          agentAvailable: this.ctx.agents.get(sessionId) !== undefined,
          running: false,
          blank: true,
          cwd: targetCwd,
          updatedAt: Date.now(),
        }

      const baseline = await this.historyController.readBaseline({
        address: { kind: 'session', sessionId },
        ...(request.budget === undefined ? {} : { budget: request.budget }),
        ...(request.navigationId === undefined ? {} : { navigationId: request.navigationId }),
        ...(request.trace === undefined ? {} : { trace: request.trace }),
      }, signal)

      return {
        sessionId,
        session: summary,
        reused,
        ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
        baseline,
      }
    })
  }

  /**
   * Set or release plugin-owned navigation metadata on an existing Session.
   * @param request - Session identity and the presentation or null.
   * @returns accepted metadata and its durable event sequence.
   */
  @Remote('setPresentation')
  setPresentation(request: SessionPresentationRequest): Promise<SessionPresentationValue> {
    assertSessionWritable(this.ctx, request.sessionId, 'setPresentation')
    return this.commands.setPresentation(request)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    assertSessionWritable(this.ctx, request.sessionId, 'selectModel')
    return this.commands.selectModel(request)
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    assertSessionWritable(this.ctx, request.sessionId, 'rename')
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session, optional exact inclusive event boundary, migration preflight choice, and child origin.
   * @returns the new Session identity.
   */
  @Remote('fork')
  fork(request: SessionForkRequest): Promise<SessionForkValue> {
    assertSessionWritable(this.ctx, request.sessionId, 'fork')
    return this.commands.fork(request)
  }

  /**
   * Destroy one archived Session log and its `origin === 'subagent'` descendants.
   * @param request - archived root identity.
   * @returns deleted identities and the resulting archive set.
   */
  @Remote('delete')
  delete(request: SessionDeleteRequest): Promise<SessionDeleteValue> {
    assertSessionWritable(this.ctx, request.sessionId, 'delete')
    return this.archivedDelete.delete(request)
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    assertSessionWritable(this.ctx, request.sessionId, 'prompt')
    if (request.content.length > 0 && !hasPromptContent(request.content)) {
      throw new RemoteError('gateway/bad-request', 'prompt content must include non-whitespace text or an attachment', {})
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    // The caller is recorded only when it is not the owner, so owner messages keep their exact source.
    const principal = principalOf(this.ctx.invocation)
    const source: MessageSourceMap['user-rpc'] | MessageSourceMap['retry-rpc'] = {
      kind: request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    return this.commands.prompt(request, source)
  }

  /**
   * Read one image from the attachment store after gateway authorization.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /** Read a durable Visual reply, including when new publications are disabled. */
  @Remote('readVisualReply')
  readVisualReply(request: SessionVisualReplyRequest, signal: AbortSignal): Promise<SessionVisualReplyValue> {
    signal.throwIfAborted()
    return this.commands.readVisualReply(request, signal)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    assertSessionWritable(this.ctx, request.sessionId, 'updateQueue')
    return this.commands.updateQueue(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    return this.commands.cancel(request)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @deprecated Use `events`; this entry point remains for existing Web callers.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor; an omitted `throughSeq` selects the observed log end.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor.
   */
  @Remote
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal)
  }

  /**
   * Subscribe to Session events without reading a snapshot.
   * @param request - Session address.
   * @param signal - subscription cancellation.
   * @returns readiness and subsequent events, without a snapshot.
   */
  @Remote({ mode: 'stream' })
  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    return this.historyController.observeEvent(request, signal)
  }

  /**
   * Subscribe to Session projection changes.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns readiness followed by one projection change frame per driven event.
   */
  @Remote({ mode: 'stream' })
  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.historyController.observeProjections(request, signal)
  }

  /**
   * Read passive Session state.
   * @param request - target Session.
   * @param signal - read cancellation.
   * @returns current passive state.
   */
  @Remote
  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.stateController.state(request, signal)
  }

  /**
   * Subscribe to complete Session state replacements.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns complete passive state replacements.
   */
  @Remote({ mode: 'stream' })
  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.stateController.observeState(request, signal)
  }

  /**
   * Wait for Session quiescence or pending input with bounded assistant output.
   * @param request - Session, wait bounds and output window.
   * @param signal - caller cancellation.
   * @returns stopping state and bounded assistant output.
   */
  @Remote
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.stateController.wait(request, signal)
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.webController.follow(request, signal)
  }

  /**
   * Open a strictly read-only, bounded Session stream (`SessionReadPort.open`).
   * Serves first-screen blocks and records from the Host Versioned Read Model
   * without activating an Agent, followed by gap-free incremental events.
   * @param request - durable address, anchor, byte/block budget, and optional assistant stream opt-in.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one bounded `ReadBaseline` followed by ordered incremental frames.
   */
  @Remote({ mode: 'stream' })
  readOpen(request: SessionReadOpenRequest, signal: AbortSignal): AsyncIterable<SessionReadFrame> {
    return this.webController.readOpen(request, signal)
  }

  /**
   * Read one bounded older history page or expand one truncated ReadBlock (`SessionReadPort.page`).
   * @param request - durable address, optional cut/cursor, expansion target, and byte/block budget.
   * @param signal - cancellation for persistence reads.
   * @returns bounded blocks, records, and read cursors.
   */
  @Remote('readPage')
  readPage(request: SessionReadPageRequest, signal: AbortSignal): Promise<SessionReadPage> {
    return this.historyController.readPage(request, signal)
  }

  /**
   * Read exact projections, returning cached hints only when migration is required.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session read.
   * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
   */
  @Remote('projections')
  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.historyController.projections(request, signal)
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    for await (const frame of this.controlState.control(signal)) {
      switch (frame.type) {
        case 'baseline': {
          const projections = Object.fromEntries(Object.entries(frame.value.projections)
            .filter(([sessionId]) => this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId as SessionId })))
          yield { type: 'baseline', value: { ...frame.value, projections } }
          break
        }
        case 'projection':
          if (this.ctx.remoteAccess.allows({ kind: 'session', id: frame.sessionId })) yield frame
          break
        /* v8 ignore next -- closed control-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

export default SessionController
