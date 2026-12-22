/**
 * Pure-data ConversationDocument and byte-budgeted 32 MiB inactive LRU pool.
 *
 * Leaving a Session stops feed observation and places the assembled document into
 * the inactive pool without clearing its folded Contexts/Views. Warm-switching
 * back while the event window revision and registry version still match reuses
 * the document with zero refolds; incremental append/settle/prepend updates only
 * affected nodes. Evicted documents clear assembler state and hold zero DOM,
 * Observer, ReactNode, or editor references.
 */
import type {
  SessionEventLikeEntry, SessionEventSource, SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import {
  createSnapshotStore, type ObservableSnapshot, type SnapshotStore,
} from '@deepseek-ai/dsh-client-store'
import type {
  ConversationPublication, ConversationViewSnapshotMap,
  ConversationViewSnapshotStore,
} from '../contract/conversation.ts'
import type { ConversationSnapshot } from '../contract/snapshot.ts'
import { ConversationNodeAssembler, ConversationUpdateError } from './assembler.ts'

/** Default byte budget (32 MiB) for inactive pure-data ConversationDocuments. */
export const DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES = 32 * 1024 * 1024

/** Per-entry base structural overhead (assembler context/view/location indices). */
const ENTRY_BASE_OVERHEAD_BYTES = 384
/** Per-document fixed assembler & store overhead. */
const DOCUMENT_BASE_OVERHEAD_BYTES = 2048
/** Multiplier capturing derived view/group structures alongside raw event payloads. */
const ASSEMBLED_VIEW_FACTOR = 1.5
/** Depth cap to guard cyclic or deeply nested event payloads during byte estimation. */
const MAX_ESTIMATE_DEPTH = 10

const entryByteMemo = new WeakMap<object, number>()

function estimateValueBytes(value: unknown, depth: number): number {
  if (value === null || value === undefined) return 8
  switch (typeof value) {
    case 'string':
      return 32 + value.length * 2
    case 'number':
    case 'boolean':
      return 8
    case 'bigint':
      return 16
    case 'symbol':
    case 'function':
      return 16
    case 'object': {
      if (depth >= MAX_ESTIMATE_DEPTH) return 64
      if (ArrayBuffer.isView(value)) return 32 + value.byteLength
      if (value instanceof ArrayBuffer) return 32 + value.byteLength
      if (Array.isArray(value)) {
        let sum = 32
        for (let i = 0; i < value.length; i++) {
          sum += estimateValueBytes(value[i], depth + 1)
        }
        return sum
      }
      if (value instanceof Map) {
        let sum = 48
        for (const [k, v] of value) {
          sum += estimateValueBytes(k, depth + 1) + estimateValueBytes(v, depth + 1)
        }
        return sum
      }
      if (value instanceof Set) {
        let sum = 48
        for (const item of value) {
          sum += estimateValueBytes(item, depth + 1)
        }
        return sum
      }
      let sum = 48
      const record = value as Record<string, unknown>
      for (const key of Object.keys(record)) {
        sum += 16 + key.length * 2 + estimateValueBytes(record[key], depth + 1)
      }
      return sum
    }
    default:
      return 8
  }
}

/**
 * Estimate memory footprint of one immutable event-window entry, memoized by object identity.
 * @param entry - Session event window entry.
 * @returns estimated retained bytes for this entry in the pure-data document.
 */
export function estimateEventEntryBytes(entry: SessionEventLikeEntry): number {
  const cached = entryByteMemo.get(entry)
  if (cached !== undefined) return cached
  const payload = estimateValueBytes(entry.event, 0)
  const estimated = Math.ceil((ENTRY_BASE_OVERHEAD_BYTES + payload) * ASSEMBLED_VIEW_FACTOR)
  entryByteMemo.set(entry, estimated)
  return estimated
}

/**
 * Estimate pure-data memory footprint of a folded event window.
 * @param window - Contiguous session event window.
 * @returns estimated bytes retained by the document.
 */
export function estimateEventWindowBytes(window: SessionEventWindow): number {
  if (window.entries.length === 0) return 0
  let total = DOCUMENT_BASE_OVERHEAD_BYTES
  for (let i = 0; i < window.entries.length; i++) {
    total += estimateEventEntryBytes(window.entries[i]!)
  }
  return total
}

/** Diagnostic snapshot of one ConversationDocument's lifecycle and cache state. */
export interface ConversationDocumentStats {
  readonly active: boolean
  readonly folded: boolean
  readonly revision: number
  readonly estimatedBytes: number
  readonly foldCount: number
  readonly incrementalCount: number
  readonly warmHitCount: number
  readonly evictionCount: number
}

/** Diagnostic snapshot of the inactive ConversationDocument LRU pool. */
export interface ConversationDocumentPoolStats {
  readonly budgetBytes: number
  readonly inactiveCount: number
  readonly inactiveBytes: number
  readonly totalEvictions: number
}

/**
 * Observable faces published for one Session's Conversation assembly.
 */
export interface ConversationBinding {
  readonly snapshot: ObservableSnapshot<ConversationSnapshot>
  /**
   * Identity-stable source of the latest turn number, undefined unless its start is loaded and it remains open.
   * Turn changes publish synchronously while active, including without an active View.
   */
  readonly openTurn: ObservableSnapshot<number | undefined>
  /**
   * Add one selected target to the Session's monotonic active set.
   * @param target - registered or subsequently registered Conversation target.
   */
  activate(target: string): void
  /**
   * Resolve one target-owned snapshot source.
   * The first subscriber activates the target unless shell selection already
   * activated it; activation lasts for the remaining Session lifetime.
   * @param target - registered Conversation target.
   * @returns identity-stable source following the target.
   */
  target<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined>
  /**
   * Withhold rows before the latest loaded inherited marker, or restore them.
   * @param folded - whether to hide the inherited portion of the loaded window.
   */
  setInheritedHistoryFolded(folded: boolean): void
}

/**
 * Pure-data LRU pool enforcing a byte budget across inactive ConversationDocuments.
 * Active documents are never evicted; inactive documents are evicted oldest-first
 * whenever `inactiveBytes > budgetBytes`.
 */
export class ConversationDocumentPool {
  private readonly inactive = new Map<ConversationDocument, number>()
  private inactiveBytes = 0
  private totalEvictions = 0

  /**
   * @param budgetBytes - maximum retained bytes across all inactive pure-data documents.
   */
  constructor(readonly budgetBytes: number = DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES) {}

  /** Mark a document active and exempt it from inactive budget accounting/eviction. */
  pinActive(doc: ConversationDocument): void {
    const existing = this.inactive.get(doc)
    if (existing !== undefined) {
      this.inactive.delete(doc)
      this.inactiveBytes = Math.max(0, this.inactiveBytes - existing)
    }
  }

  /**
   * Park a folded inactive document at the MRU tail and evict LRU entries until within budget.
   * A single inactive document larger than the entire budget is evicted immediately.
   */
  parkInactive(doc: ConversationDocument, bytes: number): void {
    const normalized = Math.max(0, Math.round(bytes))
    const previous = this.inactive.get(doc)
    if (previous !== undefined) {
      this.inactive.delete(doc)
      this.inactiveBytes = Math.max(0, this.inactiveBytes - previous)
    }
    if (normalized === 0) return
    if (normalized > this.budgetBytes) {
      this.evictDocument(doc)
      return
    }
    this.inactive.set(doc, normalized)
    this.inactiveBytes += normalized
    this.trimToBudget()
  }

  /** Remove a document from pool tracking (e.g. on session disposal). */
  remove(doc: ConversationDocument): void {
    this.pinActive(doc)
  }

  /** Current pool occupancy and eviction counters. */
  stats(): ConversationDocumentPoolStats {
    return {
      budgetBytes: this.budgetBytes,
      inactiveCount: this.inactive.size,
      inactiveBytes: this.inactiveBytes,
      totalEvictions: this.totalEvictions,
    }
  }

  private trimToBudget(): void {
    while (this.inactiveBytes > this.budgetBytes && this.inactive.size > 0) {
      const oldest = this.inactive.keys().next().value
      if (oldest === undefined) break
      const bytes = this.inactive.get(oldest) ?? 0
      this.inactive.delete(oldest)
      this.inactiveBytes = Math.max(0, this.inactiveBytes - bytes)
      this.evictDocument(oldest)
    }
  }

  private evictDocument(doc: ConversationDocument): void {
    if (doc.evictFromPool()) {
      this.totalEvictions += 1
    }
  }
}

/**
 * Pure-data per-Session reading model implementing {@link ConversationBinding}.
 * Holds zero DOM, Observer, ReactNode, or editor references.
 */
export class ConversationDocument implements ConversationBinding {
  readonly snapshot: SnapshotStore<ConversationSnapshot>
  readonly openTurn: SnapshotStore<number | undefined>
  private readonly viewStore: ConversationViewSnapshotStore
  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()
  private revision = -1
  private registryVersion = -1
  private frame: number | undefined
  private active = false
  private folded = false
  private foldInherited = false
  private inheritedHidden = false
  private pendingFlush = false
  private estimatedBytes = 0
  private foldCount = 0
  private incrementalCount = 0
  private warmHitCount = 0
  private evictionCount = 0
  private disposeFeed: () => void = () => {}
  private disposeActive: () => void = () => {}

  constructor(
    private readonly feed: SessionEventSource,
    private readonly assembler: ConversationNodeAssembler,
    private readonly activeSource: ObservableSnapshot<boolean>,
    private readonly pool: ConversationDocumentPool,
    private readonly readRegistryVersion: () => number,
    private readonly onActiveChange?: (active: boolean) => void,
  ) {
    this.viewStore = assembler
    this.snapshot = createSnapshotStore(this.currentSnapshot())
    this.openTurn = createSnapshotStore(assembler.openTurn())
  }

  /**
   * Begin following the active-facet signal; the owner registers disposal first so
   * subscriptions acquired before a failed initial fold remain owned.
   */
  start(): void {
    this.disposeActive = this.activeSource.subscribe(() => {
      this.setActive(this.activeSource.getSnapshot())
    })
    this.setActive(this.activeSource.getSnapshot())
  }

  target<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined> {
    let source = this.targetSources.get(target)
    if (source === undefined) {
      const views = this.viewStore as { get(key: string): unknown }
      source = {
        getSnapshot: () => views.get(target),
        subscribe: (listener) => {
          const unsubscribe = this.snapshot.subscribe(listener)
          this.activate(target)
          return unsubscribe
        },
      }
      this.targetSources.set(target, source)
    }
    return source as ObservableSnapshot<ConversationViewSnapshotMap[Target] | undefined>
  }

  activate(target: string): void {
    this.publishing(() => this.assembler.activateTarget(target))
  }

  setInheritedHistoryFolded(folded: boolean): void {
    if (this.foldInherited === folded) return
    this.foldInherited = folded
    if (!this.folded) return
    if (this.active) {
      this.replace(this.feed.getSnapshot())
    } else {
      // A parked document at the same revision no longer represents the requested window.
      this.pool.remove(this)
      this.evictFromPool()
    }
  }

  private cut(window: SessionEventWindow): Pick<SessionEventWindow, 'entries' | 'hasMore'> {
    const marker = this.foldInherited
      ? window.entries.findLast(entry => entry.event.type === 'session/end-seed' && entry.event.data.inherited === true)?.event.seq
      : undefined
    const entries = marker === undefined ? window.entries : window.entries.filter(entry => entry.event.seq >= marker)
    this.inheritedHidden = entries.length < window.entries.length
    return { entries, hasMore: window.hasMore || this.inheritedHidden }
  }

  /**
   * Handle a low-frequency registry change. Active documents rebuild immediately;
   * inactive documents mark their folded registry version stale and defer work
   * until reactivated (or evicted).
   */
  rebuildForRegistryChange(): void {
    if (!this.active) {
      // Mark stale without rebuilding in the background; next activation refolds once.
      this.registryVersion = -1
      return
    }
    this.foldWindow()
  }

  /** Read diagnostic metrics for tests and performance instrumentation. */
  stats(): ConversationDocumentStats {
    return {
      active: this.active,
      folded: this.folded,
      revision: this.revision,
      estimatedBytes: this.estimatedBytes,
      foldCount: this.foldCount,
      incrementalCount: this.incrementalCount,
      warmHitCount: this.warmHitCount,
      evictionCount: this.evictionCount,
    }
  }

  /**
   * Evict folded pure-data assembler state when the inactive pool exceeds budget.
   * @returns whether folded state was actually cleared.
   */
  evictFromPool(): boolean {
    if (this.active || !this.folded) return false
    this.folded = false
    this.pendingFlush = false
    this.revision = -1
    this.registryVersion = -1
    this.estimatedBytes = 0
    this.inheritedHidden = false
    this.evictionCount += 1
    try {
      this.assembler.rebuildRegistry([], false)
      this.assembler.flush()
    } catch {
      // Best-effort clear of inactive folded state.
    }
    this.publishSnapshot(true)
    return true
  }

  dispose(): void {
    this.active = false
    this.folded = false
    this.pendingFlush = false
    this.revision = -1
    this.registryVersion = -1
    this.estimatedBytes = 0
    this.pool.remove(this)
    this.disposeActive()
    this.cancelFrame()
    this.disposeFeed()
    this.disposeFeed = () => {}
    this.targetSources.clear()
    this.onActiveChange?.(false)
    try {
      this.assembler.rebuildRegistry([], false)
      this.assembler.flush()
    } catch {
      // Teardown clears folded assembler state best-effort without reviving subscribers.
    }
  }

  private setActive(nextActive: boolean): void {
    if (nextActive === this.active) return
    this.active = nextActive
    if (!nextActive) {
      if (this.frame !== undefined) this.pendingFlush = true
      this.cancelFrame()
      this.disposeFeed()
      this.disposeFeed = () => {}
      this.onActiveChange?.(false)
      if (this.folded) {
        this.pool.parkInactive(this, this.estimatedBytes)
      }
      return
    }
    this.cancelFrame()
    this.pool.pinActive(this)
    this.onActiveChange?.(true)
    // A dispatch already in progress keeps a copy of its listeners, so the callback checks
    // whether the document is still active rather than relying on unsubscription alone.
    this.disposeFeed = this.feed.subscribe(() => {
      if (this.active) this.accept(this.feed.getSnapshot())
    })
    this.syncOnActivate()
  }

  /** Reconcile against the live event window upon activation with zero-fold warm reuse. */
  private syncOnActivate(): void {
    const window = this.feed.getSnapshot()
    const currentRegistryVersion = this.readRegistryVersion()
    if (this.folded && this.registryVersion === currentRegistryVersion) {
      if (window.revision === this.revision) {
        this.warmHitCount += 1
        // Flush any frame-paced update that was cancelled when leaving the session.
        if (this.pendingFlush) {
          this.pendingFlush = false
          this.flush()
          return
        }
        // Already folded at the exact same revision and registry version: 0 refolds!
        this.openTurn.set(this.assembler.openTurn())
        return
      }
      if (window.revision === this.revision + 1 && window.change.kind !== 'replace') {
        this.warmHitCount += 1
        this.pendingFlush = false
        this.accept(window, true)
        return
      }
      this.replace(window)
      return
    }
    this.foldWindow()
  }

  /** Fold the whole current window against the current registry and publish synchronously. */
  private foldWindow(): void {
    const window = this.feed.getSnapshot()
    const currentRegistryVersion = this.readRegistryVersion()
    this.folded = false
    this.pendingFlush = false
    this.cancelFrame()
    this.publishing(() => {
      const visible = this.cut(window)
      this.assembler.rebuildRegistry(visible.entries, visible.hasMore)
      this.revision = window.revision
      this.registryVersion = currentRegistryVersion
      this.estimatedBytes = estimateEventWindowBytes(window)
      this.folded = true
      this.foldCount += 1
      return this.assembler.flush()
    })
  }

  private replace(window: SessionEventWindow): void {
    const currentRegistryVersion = this.readRegistryVersion()
    this.folded = false
    this.pendingFlush = false
    this.cancelFrame()
    this.publishing(() => {
      const visible = this.cut(window)
      this.assembler.replaceWindow(visible.entries, visible.hasMore)
      this.revision = window.revision
      this.registryVersion = currentRegistryVersion
      this.estimatedBytes = estimateEventWindowBytes(window)
      this.folded = true
      this.foldCount += 1
      return this.assembler.flush()
    })
  }

  private accept(window: SessionEventWindow, forceImmediate = false): void {
    if (!this.folded || this.registryVersion !== this.readRegistryVersion()) {
      this.foldWindow()
      return
    }
    if (window.revision === this.revision) return
    if (window.revision !== this.revision + 1 || window.change.kind === 'replace') {
      this.replace(window)
      return
    }
    this.revision = window.revision
    this.incrementalCount += 1
    const emit = (publication: ConversationPublication): void => {
      if (forceImmediate && publication !== 'none') {
        this.publish('immediate')
        return
      }
      this.publish(publication)
    }
    switch (window.change.kind) {
      case 'prepend':
        this.estimatedBytes = estimateEventWindowBytes(window)
        emit(this.assembler.prepend(window.change.entries, window.hasMore))
        return
      case 'append': {
        let publication: ConversationPublication = 'none'
        let addedBytes = 0
        for (const event of window.change.entries) {
          addedBytes += estimateEventEntryBytes(event)
          const next = this.assembler.append(event)
          if (next === 'immediate' || publication === 'none') publication = next
        }
        this.estimatedBytes = this.estimatedBytes === 0
          ? estimateEventWindowBytes(window)
          : this.estimatedBytes + addedBytes
        emit(publication)
        return
      }
      case 'settle-assistant':
        this.estimatedBytes = estimateEventWindowBytes(window)
        emit(this.assembler.settleAssistant(
          window.change.attemptId,
          window.change.entry,
        ))
        return
    }
  }

  private publish(publication: ConversationPublication): void {
    if (publication === 'none') return
    if (publication === 'animation-frame' && typeof requestAnimationFrame === 'function') {
      this.pendingFlush = true
      if (this.frame !== undefined) return
      // Coalesce burst stream updates to publish on the next animation frame.
      this.frame = requestAnimationFrame(() => {
        this.frame = undefined
        this.pendingFlush = false
        this.flush()
      })
      return
    }
    this.pendingFlush = false
    this.cancelFrame()
    this.flush()
  }

  private cancelFrame(): void {
    if (this.frame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frame)
    }
    this.frame = undefined
  }

  private flush(): void {
    this.publishing(() => this.assembler.flush())
  }

  /** Publish an assembler result, including a complete rebuild that the assembler finished before it reported a failure. */
  private publishing(operation: () => boolean): void {
    let changed: boolean
    try {
      changed = operation()
    } catch (error: unknown) {
      if (error instanceof ConversationUpdateError && error.rebuilt) this.publishSnapshot(true)
      throw error
    }
    this.publishSnapshot(changed)
  }

  private publishSnapshot(changed: boolean): void {
    if (changed || this.snapshot.getSnapshot().inheritedHistoryFolded !== this.inheritedHidden) {
      this.snapshot.set(this.currentSnapshot())
    }
    this.openTurn.set(this.assembler.openTurn())
  }

  private currentSnapshot(): ConversationSnapshot {
    return {
      views: this.viewStore,
      activeTargets: this.assembler.activityTargets(),
      inheritedHistoryFolded: this.inheritedHidden,
    }
  }
}
