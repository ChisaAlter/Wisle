/** Per-Session target-neutral Conversation assembly backed by a 32 MiB pure-data ConversationDocument pool. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  ISessions, SessionBinding,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  ConversationPromptSnapshot, RequestPromptInspection, SystemPromptNode,
} from '../contract/request-inspection.ts'
import { inspectRequestPrompt } from '../contract/request-inspection.ts'
import { inspectSystemPrompt, type SystemPromptState } from '../contract/system-prompt.ts'
import { ConversationNodeAssembler } from './assembler.ts'
import {
  ConversationDocument, ConversationDocumentPool, DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES,
  type ConversationBinding, type ConversationDocumentPoolStats, type ConversationDocumentStats,
} from './document.ts'
import { ConversationEventRegistry } from './event-registry.ts'
import { HistoricalImageCache } from './historical-images.ts'
import { ConversationViewRegistry } from './view-registry.ts'
import { ConversationGroupRegistry } from './group-registry.ts'
import { ConversationInteractionRegistry } from './interaction-registry.ts'
import { UserTextRegistry } from './user-text-registry.ts'

export type { ConversationBinding, ConversationDocumentPoolStats, ConversationDocumentStats }
export { ConversationDocument, ConversationDocumentPool, DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES }

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionRetainFacetMap {
    /**
     * Active view subscription to the Session's ConversationDocument. While retained, the document
     * follows live feed updates; when the last reference is released, the document stops feed
     * observation and parks its folded pure-data state inside the 32 MiB inactive LRU pool for
     * zero-refold warm reuse.
     */
    conversation: unknown
  }
}

interface DocumentRecord {
  readonly source: SessionBinding
  readonly document: ConversationDocument
  disposeScope: () => void
}

/** Root service owning Conversation registries and the pure-data ConversationDocument pool. */
export class UiConversation extends Service {
  /** Registry of event matchers and target snapshot builders. */
  readonly events: ConversationEventRegistry
  /** Registry of target View definitions. */
  readonly views: ConversationViewRegistry
  /** Business grouping rules over already materialized target Nodes. */
  readonly groups: ConversationGroupRegistry
  /** Pure text rules and parser snapshots, independent of durable Session assembly. */
  readonly userText: UserTextRegistry
  /** Plugin-owned handlers for selection and context-menu gestures. */
  readonly interactions: ConversationInteractionRegistry
  private readonly documents = new WeakMapWithValues<SessionBinding, DocumentRecord>()
  private readonly documentPool: ConversationDocumentPool
  private readonly images: HistoricalImageCache
  private registryVersion = 0

  /**
   * @param ctx - owning Client context.
   * @param sessions - Session Controller object layer.
   * @param inactiveBudgetBytes - byte budget for inactive pure-data ConversationDocuments (defaults to 32 MiB).
   */
  constructor(
    ctx: Context,
    private readonly sessions: ISessions,
    inactiveBudgetBytes: number = DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES,
  ) {
    super(ctx, 'uiConversation')
    this.events = new ConversationEventRegistry(ctx)
    this.views = new ConversationViewRegistry(ctx)
    this.groups = new ConversationGroupRegistry(ctx, this.views)
    this.userText = new UserTextRegistry(ctx)
    this.interactions = new ConversationInteractionRegistry(ctx)
    this.documentPool = new ConversationDocumentPool(inactiveBudgetBytes)
    this.images = new HistoricalImageCache(ctx, sessions)
    const rebuild = (): void => {
      this.registryVersion += 1
      for (const record of this.documents.values) record.document.rebuildForRegistryChange()
    }
    let rebuildQueued = false
    const scheduleRebuild = (): void => {
      if (rebuildQueued) return
      rebuildQueued = true
      queueMicrotask(() => {
        rebuildQueued = false
        rebuild()
      })
    }
    ctx.effect(() => {
      const disposeEvents = this.events.subscribe(scheduleRebuild)
      const disposeViews = this.views.subscribe(scheduleRebuild)
      const disposeGroups = this.groups.subscribe(scheduleRebuild)
      return () => {
        disposeGroups()
        disposeViews()
        disposeEvents()
        for (const record of [...this.documents.values]) this.drop(record, true)
      }
    }, 'ui-conversation assembly')
  }

  /**
   * Resolve the Conversation binding for one Controller binding or Session id.
   * @param source - Session binding or identity.
   * @returns stable Conversation binding backed by a pure-data ConversationDocument.
   * @throws if the Session is unknown or its binding is no longer current.
   */
  binding(source: SessionBinding | SessionId): ConversationBinding {
    const sessionId = typeof source === 'string' ? source : source.sessionId
    const owner = typeof source === 'string' ? this.sessions.binding(source) : source
    if (owner === undefined) throw new Error(`uiConversation.binding: unknown session "${sessionId}"`)
    if (this.sessions.binding(sessionId) !== owner) {
      throw new Error(`uiConversation.binding: inactive session "${sessionId}"`)
    }
    const current = this.documents.get(owner)
    if (current !== undefined) return current.document
    const document = new ConversationDocument(
      owner.eventSource,
      new ConversationNodeAssembler(this.events, this.views, this.groups),
      this.createDocumentActiveSource(owner),
      this.documentPool,
      () => this.registryVersion,
      (active) => {
        if (active) {
          this.images.setBindingRetained(owner, true)
          return
        }
        this.images.setBindingRetained(owner, false)
        this.images.releaseSettledBinding(owner)
      },
    )
    const record: DocumentRecord = { source: owner, document, disposeScope: () => {} }
    this.documents.set(owner, record)
    const disposeScope = owner.ctx.effect(
      () => () => { this.drop(record, false) },
      'ui-conversation binding',
    )
    record.disposeScope = () => { void disposeScope() }
    try {
      document.start()
    } catch (error: unknown) {
      // A failed initial fold leaves no binding behind, so the next resolution starts afresh.
      this.drop(record, true)
      throw error
    }
    return document
  }

  /** Read inactive document pool occupancy and eviction statistics. */
  poolStats(): ConversationDocumentPoolStats {
    return this.documentPool.stats()
  }

  /** Read per-session ConversationDocument cache diagnostics, when initialized. */
  documentStats(source: SessionBinding | SessionId): ConversationDocumentStats | undefined {
    const owner = typeof source === 'string' ? this.sessions.binding(source) : source
    if (owner === undefined) return undefined
    return this.documents.get(owner)?.document.stats()
  }

  /**
   * Whether a view reference currently activates this exact Session binding's document;
   * a same-id replacement generation's counts do not apply to a stale binding.
   */
  private createDocumentActiveSource(owner: SessionBinding): ObservableSnapshot<boolean> {
    const info = this.sessions.retainInfo(owner.sessionId)
    return {
      getSnapshot: () => this.sessions.binding(owner.sessionId) === owner
        && (info.getSnapshot().retainedFacets?.conversation ?? 0) > 0,
      subscribe: listener => info.subscribe(listener),
    }
  }

  /**
   * Resolve one Gateway-authorized durable image URL, cached per Session so
   * every Conversation target shares one read and one browser URL.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference from a session event.
   * @returns browser URL valid until the Session binding is released.
   */
  imageUrl(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    return this.images.resolve(sessionId, attachment)
  }

  /**
   * Read a cached durable image URL synchronously when one is available.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference from a session event.
   * @returns current preview or canonical URL, if cached.
   */
  peekImageUrl(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    return this.images.peek(sessionId, attachment)
  }

  /**
   * Adopt an already-displayable URL for one durable reference (see
   * HistoricalImageCache.seed): the transcript node then renders it without a
   * byte round-trip.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference the URL displays.
   * @param url - browser URL to adopt.
   * @returns whether the cache took URL ownership.
   */
  seedImageUrl(sessionId: SessionId, attachment: ImageAttachmentRef, url: string): boolean {
    return this.images.seed(sessionId, attachment, url)
  }

  /**
   * Interpret a system message or surface replacement for target-owned prompt Definitions.
   * @param previous - System facts at the preceding relevant loaded event.
   * @param event - Durable system message or positional replacement.
   * @returns Immutable prompt interpretation at this event.
   */
  inspectSystemPrompt(previous: SystemPromptState | undefined, event: SessionEvent): SystemPromptState {
    return inspectSystemPrompt(previous, event)
  }

  /**
   * Canonicalize one `request/header` event against the previous prompt state
   * and the `system/message` node in force.
   *
   * A pure interpretation shared by the Chat and Trajectory Definitions, exposed
   * as a service method because cross-plugin value imports are forbidden in
   * client bundles.
   * @param previous - prompt recorded by the preceding loaded header, if any.
   * @param event - the `request/header` session event to interpret.
   * @param system - effective prompt after loaded surface replacements, if any.
   * @returns the canonical prompt snapshot and any model-visible change.
   */
  inspectRequestPrompt(
    previous: ConversationPromptSnapshot | undefined,
    event: SessionEvent<'request/header'>,
    system: SystemPromptNode | undefined,
  ): RequestPromptInspection {
    return inspectRequestPrompt(previous, event, system)
  }

  private drop(record: DocumentRecord, releaseScope: boolean): void {
    if (this.documents.get(record.source) !== record) return
    this.documents.delete(record.source)
    record.document.dispose()
    this.images.releaseBinding(record.source)
    if (releaseScope) record.disposeScope()
  }
}
