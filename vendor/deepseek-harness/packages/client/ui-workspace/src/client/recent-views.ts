/** Recently viewed Sessions that keep their history stream after leaving the main view. */
import type {
  ISessions, SessionListState, SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Fallback cap on idle recent views before Host configuration delivers `recentViewLimit`. */
export const DEFAULT_UNCONFIGURED_RECENT_VIEW_LIMIT = 32

/** Hard upper bound across all retained recent views (idle plus attention-protected). */
export const DEFAULT_MAX_TOTAL_RECENT_VIEWS = 48

/** Optional capacity bounds for {@link RecentSessionViews}. */
export interface RecentSessionViewsOptions {
  readonly maxFallbackLimit?: number
  readonly maxTotalRetained?: number
}

/**
 * Attention-ordered bounded LRU retention of non-blank Sessions left by the main view.
 *
 * The state records only what the user did: the LRU order in which Sessions left the main view and the Session it
 * shows now. {@link RecentSessionViews.sync} derives the Sessions to hold from that state and the current Session,
 * Workspace, and status snapshots, then retains the missing ones before releasing the rest. Each held Session has
 * one `recentViews` reference without facets, so its history stays loaded but nothing is derived from it.
 *
 * A Session that is running, awaits the user, or has an unread completion is uncounted up to the hard total ceiling;
 * beyond either bound, the least recently left unpinned Session is evicted first, then the least recently left pinned
 * one. An evicted, removed, archived, or blank Session also leaves the LRU, so it returns only when the main view
 * leaves it again.
 */
export class RecentSessionViews {
  /** Candidate Sessions left by the main view in LRU order (oldest first, most recently left last). */
  private readonly lru = new Set<SessionId>()
  private current: SessionId | undefined
  private readonly held = new Map<SessionId, SessionReference>()
  private readonly maxFallbackLimit: number
  private readonly maxTotalRetained: number
  private syncing = false
  /** Incremented by every sync request, so a running pass repeats while requests arrive during it. */
  private requests = 0
  private cancelDeferredSync: (() => void) | undefined

  /**
   * @param sessions - Session Controller that owns the references.
   * @param workspaces - Workspace Controller whose archived Sessions leave the list and whose pins order eviction.
   * @param status - unified Session UI status deciding which Sessions need attention.
   * @param limit - Host-synced count of Sessions needing no attention kept besides the main-view Session;
   * absent until a value arrives.
   * @param options - Optional hard LRU capacity caps.
   */
  constructor(
    private readonly sessions: Pick<ISessions, 'list' | 'retain' | 'subagentAddress'>,
    private readonly workspaces: Pick<IWorkspaces, 'list'>,
    private readonly status: ObservableSnapshot<SessionStatusSnapshot>,
    private readonly limit: ObservableSnapshot<number | undefined>,
    options: RecentSessionViewsOptions = {},
  ) {
    this.maxFallbackLimit = Math.max(0, Math.floor(options.maxFallbackLimit ?? DEFAULT_UNCONFIGURED_RECENT_VIEW_LIMIT))
    this.maxTotalRetained = Math.max(0, Math.floor(options.maxTotalRetained ?? DEFAULT_MAX_TOTAL_RECENT_VIEWS))
  }

  /**
   * Record the Session the main view shows now and sync; call after retaining its main-view reference and before
   * releasing the previous one, so the previous Session is retained here first.
   * @param sessionId - Session the main view shows, or undefined when it shows none.
   * @param options - when `deferSync` is true in a frame-scheduled environment, protect `previous` in O(1) now and
   * defer full LRU classification and eviction until after the next frame.
   */
  show(sessionId: SessionId | undefined, options?: { readonly deferSync?: boolean }): void {
    const previous = this.current
    if (previous !== undefined && previous !== sessionId) {
      this.lru.delete(previous)
      this.lru.add(previous)
    }
    if (sessionId !== undefined) this.lru.delete(sessionId)
    this.current = sessionId
    if (options?.deferSync === true && typeof globalThis.requestAnimationFrame === 'function') {
      if (previous !== undefined && previous !== sessionId && !this.held.has(previous)) {
        const { byId } = this.sessions.list.getSnapshot()
        const archived = this.workspaces.list.getSnapshot().archivedSessionIds
        const row = byId[previous]
        if (row !== undefined && !row.blank && !archived.includes(previous)) {
          this.acquire(previous)
        }
      }
      this.scheduleDeferredSync()
      return
    }
    this.sync()
  }

  /**
   * Immediately drop and release all matching Sessions from the current marker, LRU queue, and held refs
   * so cleared-account or dismissed Sessions cannot stay resident in memory.
   * @param predicate - returns true for Session ids that must be evicted.
   */
  evict(predicate: (sessionId: SessionId) => boolean): void {
    if (this.current !== undefined && predicate(this.current)) {
      this.current = undefined
    }
    for (const id of [...this.lru]) {
      if (predicate(id)) this.lru.delete(id)
    }
    for (const [id, reference] of [...this.held]) {
      if (!predicate(id)) continue
      this.held.delete(id)
      reference.release()
    }
    this.sync()
  }

  /**
   * Sync whenever the Session list, Workspace list, Session UI status, or recent-view limit changes.
   * @returns disposer that stops syncing and releases every held Session.
   */
  start(): () => void {
    const sync = (): void => {
      if (this.cancelDeferredSync !== undefined) return
      this.sync()
    }
    const stops = [
      this.sessions.list.subscribe(sync),
      this.workspaces.list.subscribe(sync),
      this.status.subscribe(sync),
      this.limit.subscribe(sync),
    ]
    return () => {
      this.clearDeferredSync()
      for (const stop of stops) stop()
      this.lru.clear()
      this.current = undefined
      this.sync()
    }
  }

  private scheduleDeferredSync(): void {
    if (this.cancelDeferredSync !== undefined) return
    let cancelled = false
    let timerId: ReturnType<typeof setTimeout> | undefined
    const rafId = globalThis.requestAnimationFrame(() => {
      if (cancelled) return
      // Run after the frame paints so LRU classification and eviction stay off the navigation frame.
      timerId = setTimeout(() => {
        if (cancelled) return
        this.cancelDeferredSync = undefined
        this.sync()
      }, 0)
    })
    this.cancelDeferredSync = () => {
      cancelled = true
      if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(rafId)
      if (timerId !== undefined) clearTimeout(timerId)
    }
  }

  private clearDeferredSync(): void {
    const cancel = this.cancelDeferredSync
    this.cancelDeferredSync = undefined
    cancel?.()
  }

  /**
   * Hold exactly the Sessions the current state selects, retaining before releasing. Retaining publishes the
   * Session list synchronously, so a re-entrant call only records its request and the running sync repeats.
   */
  sync(): void {
    this.clearDeferredSync()
    this.requests++
    if (this.syncing) return
    this.syncing = true
    try {
      let handled: number
      do {
        handled = this.requests
        const nextOrder = this.selected()
        this.replaceLru(nextOrder)
        const wanted = new Set(nextOrder)
        for (const sessionId of nextOrder) {
          if (!this.held.has(sessionId)) this.acquire(sessionId)
        }
        for (const [sessionId, reference] of [...this.held]) {
          if (wanted.has(sessionId)) continue
          this.held.delete(sessionId)
          reference.release()
        }
      } while (this.requests !== handled)
    } finally {
      this.syncing = false
    }
  }

  private replaceLru(mostRecentFirst: readonly SessionId[]): void {
    this.lru.clear()
    for (let index = mostRecentFirst.length - 1; index >= 0; index -= 1) {
      const id = mostRecentFirst[index]
      if (id !== undefined) this.lru.add(id)
    }
  }

  /**
   * The candidates to keep, most recently left first: attention-protected Sessions (up to the hard ceiling,
   * prioritizing actively running / awaiting / main-view retained before unread completions) plus up to `limit`
   * counted idle Sessions within the total ceiling.
   */
  private selected(): SessionId[] {
    if (this.maxTotalRetained === 0 || this.lru.size === 0) return []
    const { byId } = this.sessions.list.getSnapshot()
    const workspaces = this.workspaces.list.getSnapshot()
    const status = this.status.getSnapshot()
    const archived = new Set(workspaces.archivedSessionIds)
    const eligible: SessionId[] = []
    for (const id of [...this.lru].reverse()) {
      if (id !== this.current && isEligible(id, byId, archived)) eligible.push(id)
    }
    if (eligible.length === 0) return []

    const pinned = new Set(workspaces.pinnedSessionIds)
    const counted: SessionId[] = []
    const activeProtected: SessionId[] = []
    const unreadProtected: SessionId[] = []
    for (const id of eligible) {
      if (isActiveProtected(id, byId, status)) {
        activeProtected.push(id)
      } else if (hasUnreadCompletion(id, status)) {
        unreadProtected.push(id)
      } else {
        counted.push(id)
      }
    }

    // Prioritize actively running / awaiting / main-view retained over unread completions when hitting hard cap.
    const orderedProtected = [
      ...orderByPin(activeProtected, pinned),
      ...orderByPin(unreadProtected, pinned),
    ].slice(0, this.maxTotalRetained)
    const keptProtected = new Set(orderedProtected)

    const configuredLimit = this.limit.getSnapshot()
    const rawCountedLimit = configuredLimit === undefined ? this.maxFallbackLimit : Math.max(0, configuredLimit)
    const remainingTotal = Math.max(0, this.maxTotalRetained - keptProtected.size)
    const countedCap = Math.min(rawCountedLimit, remainingTotal)
    const keptCounted = new Set(orderByPin(counted, pinned).slice(0, countedCap))

    return eligible.filter(id => keptCounted.has(id) || keptProtected.has(id))
  }

  private acquire(sessionId: SessionId): void {
    const target = this.sessions.subagentAddress(sessionId) ?? sessionId
    try {
      this.held.set(sessionId, this.sessions.retain(target, { source: 'recentViews' }))
    } catch (error: unknown) {
      // Without the reference the Session is released with its main-view reference; navigation continues.
      console.warn('recent Session view retention failed:', error)
      this.lru.delete(sessionId)
      this.requests++
    }
  }
}

function orderByPin(ids: readonly SessionId[], pinned: ReadonlySet<SessionId>): SessionId[] {
  return [...ids.filter(id => pinned.has(id)), ...ids.filter(id => !pinned.has(id))]
}

/** Whether a left Session may be kept: it is listed, not blank, and not archived. */
function isEligible(sessionId: SessionId, byId: SessionListState['byId'], archived: ReadonlySet<SessionId>): boolean {
  const row = byId[sessionId]
  return row !== undefined && !row.blank && !archived.has(sessionId)
}

/** Whether the Session is running, awaiting user interaction, or already retained by mainView before display. */
function isActiveProtected(sessionId: SessionId, byId: SessionListState['byId'], status: SessionStatusSnapshot): boolean {
  const current = status.get(sessionId)
  return byId[sessionId]?.running === true || current?.running === true
    || current?.pendingInteraction !== undefined || (byId[sessionId]?.retainedBy.mainView ?? 0) > 0
}

/** Whether the Session holds an unread completion. */
function hasUnreadCompletion(sessionId: SessionId, status: SessionStatusSnapshot): boolean {
  return status.get(sessionId)?.completionUnread === true
}
