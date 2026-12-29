/**
 * Root-scoped resident ChatView host (`conversation.view.resident`, id='chat').
 *
 * Maintains a bounded LRU pool (up to 4 recent sessions) of mounted ChatView +
 * ChatFlow subtrees. Inactive slots stay mounted behind `content-visibility: hidden`
 * + `inert` + `FreezeScopeBinding`, so warm switches flip attributes with 0 unmounts,
 * 0 mounts, 0 listener churn, and preserved per-session scroll positions.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ResidentChatSessionBinding, ResidentChatViewSlotProps } from '../contract/slots.ts'
import { ChatProgressiveMountContext } from './ChatFlow.tsx'
import { ChatView } from './ChatView.tsx'
import css from './ChatView.module.css'

/** Maximum number of recently visited non-blank sessions kept resident in the DOM LRU pool. */
export const MAX_RESIDENT_SESSIONS = 4

const NOOP_SUBSCRIBE = (): (() => void) => () => {}

function useDynamicSelector<T, S>(
  source: ObservableSnapshot<T>,
  selector: (value: T) => S,
  equal: (left: S, right: S) => boolean = Object.is,
): S {
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalRef = useRef(equal)
  equalRef.current = equal
  const cacheRef = useRef<{
    hasValue: boolean
    source: unknown
    raw: T | undefined
    selected: S | undefined
  }>({ hasValue: false, source: undefined, raw: undefined, selected: undefined })

  const subscribe = useCallback(
    (listener: () => void) => source.subscribe(listener),
    [source],
  )
  const getSnapshot = useCallback((): S => {
    const raw = source.getSnapshot()
    const cache = cacheRef.current
    if (cache.hasValue && cache.source === source && Object.is(cache.raw, raw)) {
      return cache.selected as S
    }
    const next = selectorRef.current(raw)
    if (cache.hasValue && cache.source === source && equalRef.current(cache.selected as S, next)) {
      cache.raw = raw
      return cache.selected as S
    }
    cacheRef.current = { hasValue: true, source, raw, selected: next }
    return next
  }, [source])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useDynamicSnapshotHook<T>(source: ObservableSnapshot<T>) {
  return useCallback(<S,>(
    selector: (value: T) => S,
    equal?: (left: S, right: S) => boolean,
  ): S => useDynamicSelector(source, selector, equal), [source])
}

const ABSENT_PROJECTION = { subscribe: NOOP_SUBSCRIBE, getSnapshot: () => undefined }

function useDynamicProjectionHook(resolveProjection: ResidentChatSessionBinding['projection']): UseProjection {
  return useCallback((key: string, selector = (value: unknown) => value, equal?: (a: unknown, b: unknown) => boolean) =>
    useDynamicSelector(resolveProjection(key) ?? ABSENT_PROJECTION, selector, equal), [resolveProjection]) as UseProjection
}

interface ResidentSlotEntry {
  readonly sessionId: SessionId
  readonly binding: ResidentChatSessionBinding
  readonly mountedAt: number
  readonly lastUsed: number
}

interface ResidentPoolState {
  readonly slots: readonly ResidentSlotEntry[]
  readonly tick: number
  readonly pendingEvictIds: ReadonlySet<SessionId>
}

interface DerivedResidentPool {
  readonly nextState: ResidentPoolState
  readonly changed: boolean
}

interface IdleWindow {
  readonly requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number
  readonly cancelIdleCallback?: (id: number) => void
}

const EMPTY_EVICT_IDS: ReadonlySet<SessionId> = new Set()

const INITIAL_POOL_STATE: ResidentPoolState = {
  slots: [],
  tick: 0,
  pendingEvictIds: EMPTY_EVICT_IDS,
}

/**
 * Purely derive the next resident LRU pool snapshot without mutating committed state
 * or refs during render, keeping existing slot array indices unchanged so React
 * never moves resident DOM subtrees.
 */
function deriveResidentPool(
  state: ResidentPoolState,
  activeId: SessionId | undefined,
  activeResolved: ResidentChatSessionBinding | undefined,
  resolveChatSession: (sessionId: SessionId | undefined) => ResidentChatSessionBinding | undefined,
): DerivedResidentPool {
  const liveSlots: ResidentSlotEntry[] = []
  const liveIds = new Set<SessionId>()
  let slotsChanged = false

  for (const entry of state.slots) {
    const binding = entry.sessionId === activeResolved?.sessionId
      ? activeResolved
      : resolveChatSession(entry.sessionId)
    if (binding === entry.binding) {
      liveSlots.push(entry)
      liveIds.add(entry.sessionId)
    } else {
      slotsChanged = true
    }
  }

  const nextPendingEvict = new Set<SessionId>()
  let pendingChanged = false
  for (const id of state.pendingEvictIds) {
    if (liveIds.has(id)) {
      nextPendingEvict.add(id)
    } else {
      pendingChanged = true
    }
  }

  let nextTick = state.tick
  if (activeId !== undefined && activeResolved !== undefined) {
    const wasPendingEvict = nextPendingEvict.delete(activeId)
    if (wasPendingEvict) {
      pendingChanged = true
    }
    const existingIndex = liveSlots.findIndex(entry => entry.sessionId === activeId)
    if (existingIndex === -1) {
      nextTick += 1
      liveSlots.push({ sessionId: activeId, binding: activeResolved, mountedAt: nextTick, lastUsed: nextTick })
      slotsChanged = true
    } else {
      const existing = liveSlots[existingIndex]
      const isAlreadyMostRecent = existing !== undefined
        && liveSlots.every(entry => entry.sessionId === activeId || entry.lastUsed < existing.lastUsed)
      if (existing !== undefined && (!isAlreadyMostRecent || wasPendingEvict)) {
        nextTick += 1
        liveSlots[existingIndex] = { ...existing, lastUsed: nextTick }
        slotsChanged = true
      }
    }

    // Mark excess oldest non-active slots for idle eviction rather than synchronously
    // unmounting hundreds of DOM nodes inside the switch paint frame.
    let activePoolSize = liveSlots.length - nextPendingEvict.size
    while (activePoolSize > MAX_RESIDENT_SESSIONS) {
      let oldestId: SessionId | undefined
      let oldestTick = Infinity
      for (const candidate of liveSlots) {
        if (candidate.sessionId === activeId || nextPendingEvict.has(candidate.sessionId)) continue
        if (candidate.lastUsed < oldestTick) {
          oldestTick = candidate.lastUsed
          oldestId = candidate.sessionId
        }
      }
      if (oldestId === undefined) break
      nextPendingEvict.add(oldestId)
      pendingChanged = true
      activePoolSize -= 1
    }
  }

  const changed = slotsChanged || pendingChanged || nextTick !== state.tick
  const nextState: ResidentPoolState = changed
    ? {
      slots: slotsChanged ? liveSlots : state.slots,
      tick: nextTick,
      pendingEvictIds: pendingChanged ? nextPendingEvict : state.pendingEvictIds,
    }
    : state
  return { nextState, changed }
}

interface ResidentChatSlotProps extends Omit<ResidentChatViewSlotProps, 'sessionId' | 'active' | 'resolveChatSession' | 'subscribeChatSessions'> {
  readonly slotSessionId: SessionId
  readonly slotActive: boolean
  readonly resolved: ResidentChatSessionBinding
}

const ResidentChatSlotBody = memo(function ResidentChatSlotBody(props: ResidentChatSlotProps) {
  const { slotActive, resolved } = props
  const useSession = useDynamicSnapshotHook(resolved.session)
  const useChat = useDynamicSnapshotHook(resolved.chat)
  const useConversation = useDynamicSnapshotHook(resolved.conversation)
  const useStore = useDynamicSnapshotHook(resolved.store)
  const useProjection = useDynamicProjectionHook(resolved.projection)

  return (
    <ChatView
      {...props}
      {...resolved}
      active={slotActive}
      useSession={useSession}
      useChat={useChat}
      useConversation={useConversation}
      useProjection={useProjection}
      useStore={useStore}
    />
  )
})

const PassthroughScope: NonNullable<ResidentChatViewSlotProps['FreezeScopeBinding']> = ({ children }) => children

const ResidentChatSlot = memo(function ResidentChatSlot(props: ResidentChatSlotProps) {
  const { slotSessionId, slotActive, FreezeScopeBinding } = props
  const ScopeFreezer = FreezeScopeBinding ?? PassthroughScope
  const containerRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = containerRef.current
    if (el === null) return
    if (slotActive) {
      el.removeAttribute('inert')
      if ('inert' in el) el.inert = false
    } else {
      el.setAttribute('inert', '')
      if ('inert' in el) el.inert = true
    }
  }, [slotActive])

  return (
    <div
      ref={containerRef}
      className={slotActive ? css.residentSlotActive : css.residentSlotHidden}
      data-chat-resident-slot={slotSessionId}
      data-chat-resident-active={slotActive ? '' : undefined}
      aria-hidden={!slotActive || undefined}
    >
      <ScopeFreezer frozen={!slotActive} matchKey={slotSessionId}>
        <ResidentChatSlotBody {...props} />
      </ScopeFreezer>
    </div>
  )
})

/**
 * Root-scoped resident Chat view wrapper registered under `conversation.view.resident` (`id: 'chat'`).
 * Keeps up to MAX_RESIDENT_SESSIONS recently visited sessions mounted behind `content-visibility: hidden`
 * and `inert` so warm switches perform 0 unmounts and 0 DOM recreations.
 */
export function ResidentChatView(props: ResidentChatViewSlotProps) {
  const {
    sessionId,
    active,
    resolveChatSession,
    subscribeChatSessions,
    viewRequest,
    ...slotBaseProps
  } = props

  const [pool, setPool] = useState<ResidentPoolState>(INITIAL_POOL_STATE)
  const [evictVersion, setEvictVersion] = useState(0)
  const activeIdRef = useRef<SessionId | undefined>(undefined)
  // A logout or handoff can release a parked binding without changing the
  // selected session. The same id may later identify a fresh binding whose
  // transcript, subscriptions and scroll container must start together.
  const readBindings = useMemo(() => {
    let cached: { active: ResidentChatSessionBinding | undefined, allLive: boolean } | undefined
    return () => {
      const resolved = resolveChatSession(sessionId)
      const allLive = pool.slots.every(entry => resolveChatSession(entry.sessionId) === entry.binding)
      if (cached === undefined || cached.active !== resolved || cached.allLive !== allLive) {
        cached = { active: resolved, allLive }
      }
      return cached
    }
  }, [pool.slots, resolveChatSession, sessionId])
  const { active: activeResolved } = useSyncExternalStore(subscribeChatSessions, readBindings, readBindings)

  // Subscribe to the active session's blank flag so blank sessions never allocate
  // or evict LRU slots, yet seamlessly promote to a resident slot once content arrives.
  const activeSession = activeResolved?.session
  const subscribeBlank = useCallback(
    (listener: () => void) => activeSession?.subscribe(listener) ?? NOOP_SUBSCRIBE(), [activeSession],
  )
  const readBlank = () => activeSession?.getSnapshot().blank ?? true
  const activeIsBlank = useSyncExternalStore(subscribeBlank, readBlank, readBlank)

  // Insert or touch the active non-blank resolved session without reordering existing array items
  // so React never moves resident DOM subtrees during LRU updates. Blank/inactive targets park
  // all existing slots with 0 allocations and 0 evictions.
  const activeId = active && activeResolved !== undefined && !activeIsBlank
    ? activeResolved.sessionId
    : undefined
  const { nextState, changed } = deriveResidentPool(
    pool,
    activeId,
    activeResolved,
    resolveChatSession,
  )

  useLayoutEffect(() => {
    activeIdRef.current = activeId
    if (!changed) return
    setPool((current) => {
      if (current === pool) return nextState
      const reconciled = deriveResidentPool(current, activeId, activeResolved, resolveChatSession)
      return reconciled.changed ? reconciled.nextState : current
    })
  }, [changed, pool, nextState, activeId, activeResolved, resolveChatSession])

  // Keep the first idle deadline across rapid switches; flush reads the latest
  // activeIdRef and pendingEvictIds, avoiding starvation on repeated navigation.
  const hasPendingEviction = pool.pendingEvictIds.size > 0
  const hasBacklog = pool.pendingEvictIds.size > 1
  useEffect(() => {
    if (!hasPendingEviction) return
    const flushEviction = (): void => {
      setPool((current) => {
        if (current.pendingEvictIds.size === 0) return current
        const keepActiveId = activeIdRef.current
        return {
          slots: current.slots.filter(
            entry => entry.sessionId === keepActiveId || !current.pendingEvictIds.has(entry.sessionId),
          ),
          tick: current.tick,
          pendingEvictIds: EMPTY_EVICT_IDS,
        }
      })
      // A switch batched with this flush can leave pendingEvictIds non-empty;
      // advance the version so that batch schedules a fresh callback.
      setEvictVersion(v => v + 1)
    }
    const win: IdleWindow | undefined = typeof window !== 'undefined' ? window : undefined
    // A second pending view means navigation is outpacing idle delivery.
    // Queue cleanup outside the click handler before more views accumulate.
    if (!hasBacklog && typeof win?.requestIdleCallback === 'function') {
      const handle = win.requestIdleCallback(flushEviction, { timeout: 200 })
      return () => { win.cancelIdleCallback?.(handle) }
    }
    const timer = setTimeout(flushEviction, 0)
    return () => { clearTimeout(timer) }
  }, [hasPendingEviction, hasBacklog, evictVersion])

  const liveSlots = nextState.slots
  if (liveSlots.length === 0) return null

  return (
    <ChatProgressiveMountContext.Provider value={true}>
      <div className={css.residentHost} data-chat-resident-host="">
        {liveSlots.map((entry) => {
          const slotActive = activeId === entry.sessionId
          return (
            <ResidentChatSlot
              {...slotBaseProps}
              viewRequest={slotActive ? viewRequest : null}
              key={entry.mountedAt}
              slotSessionId={entry.sessionId}
              slotActive={slotActive}
              resolved={entry.binding}
            />
          )
        })}
      </div>
    </ChatProgressiveMountContext.Provider>
  )
}
