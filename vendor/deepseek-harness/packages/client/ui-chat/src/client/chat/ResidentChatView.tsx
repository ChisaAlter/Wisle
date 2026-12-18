/**
 * Root-scoped resident ChatView host (`conversation.view.resident`, id='chat').
 *
 * Maintains a bounded LRU pool (up to 3 recent sessions) of mounted ChatView +
 * ChatFlow subtrees. Inactive slots stay mounted behind `content-visibility: hidden`
 * + `inert` + `FreezeScopeBinding`, so warm switches flip attributes with 0 unmounts,
 * 0 mounts, 0 listener churn, and preserved per-session scroll positions.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { SessionSnapshot, UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationSnapshot, ConversationViewSnapshotStore,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EMPTY_CHAT_SNAPSHOT } from '../contract/snapshot.ts'
import type {
  ChatViewInjected, ChatViewSlotProps, ResidentChatSessionBinding, ResidentChatViewSlotProps,
} from '../contract/slots.ts'
import { ChatProgressiveMountContext } from './ChatFlow.tsx'
import { ChatView } from './ChatView.tsx'
import css from './ChatView.module.css'

/** Maximum number of recently visited non-blank sessions kept resident in the DOM LRU pool. */
export const MAX_RESIDENT_SESSIONS = 4

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

const EMPTY_SESSION_SNAPSHOT = {
  openState: 'idle',
  openError: null,
  hasMore: false,
  loadingOlder: false,
  historyLoadStatus: 'idle',
  historyWasPartial: false,
  running: false,
  blank: true,
  pendingSubmissions: [],
} as unknown as SessionSnapshot

const EMPTY_VIEW_STORE: ConversationViewSnapshotStore = {
  get: () => undefined,
  grouped: () => undefined,
}

const EMPTY_CONVERSATION_SNAPSHOT: ConversationSnapshot = {
  views: EMPTY_VIEW_STORE,
  activeTargets: EMPTY_STRING_SET,
}

const NOOP_CHAT_SCROLL: ChatViewInjected['chatScroll'] = {
  save: () => {},
  read: () => null,
}

const NOOP_LOAD_IMAGE: ChatViewInjected['loadImage'] = Object.assign(
  async () => '',
  { peek: () => undefined },
)

function useDynamicSelector<T, S>(
  source: HostObservable<T> | ObservableSnapshot<T> | undefined,
  fallbackValue: T,
  selector: (value: T) => S,
  equal: (left: S, right: S) => boolean = Object.is,
): S {
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalRef = useRef(equal)
  equalRef.current = equal
  const fallbackRef = useRef(fallbackValue)
  fallbackRef.current = fallbackValue
  const cacheRef = useRef<{
    hasValue: boolean
    source: unknown
    raw: T | undefined
    selected: S | undefined
  }>({ hasValue: false, source: undefined, raw: undefined, selected: undefined })

  const subscribe = useCallback(
    (listener: () => void) => source === undefined ? NOOP_SUBSCRIBE() : source.subscribe(listener),
    [source],
  )
  const getSnapshot = useCallback((): S => {
    const raw = source === undefined ? fallbackRef.current : source.getSnapshot()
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

function useDynamicSnapshotHook<T>(
  source: HostObservable<T> | ObservableSnapshot<T> | undefined,
  fallbackValue: T,
) {
  const sourceRef = useRef(source)
  sourceRef.current = source
  const fallbackRef = useRef(fallbackValue)
  fallbackRef.current = fallbackValue
  return useCallback(<S,>(
    selector: (value: T) => S,
    equal?: (left: S, right: S) => boolean,
  ): S => useDynamicSelector(sourceRef.current, fallbackRef.current, selector, equal), [])
}

function useDynamicProjectionHook(
  resolveProjection: ((key: string) => HostObservable<unknown> | undefined) | undefined,
): UseProjection {
  const resolverRef = useRef(resolveProjection)
  resolverRef.current = resolveProjection
  return useCallback((key: string): unknown => {
    const source = resolverRef.current?.(key)
    return useDynamicSelector(source, undefined, v => v)
  }, []) as UseProjection
}

const EMPTY_CHAT_STORE_STATE = { turnProcessOpen: {} }
const NOOP_CHAT_ACTIONS = {
  setTurnProcessOpen: () => {},
}

interface ResidentSlotEntry {
  readonly sessionId: SessionId
  lastUsed: number
}

interface ResidentChatSlotProps extends Omit<ResidentChatViewSlotProps, 'sessionId' | 'active' | 'resolveChatSession' | 'subscribeChatSessions'> {
  readonly slotSessionId: SessionId
  readonly slotActive: boolean
  readonly resolved: ResidentChatSessionBinding
}

const ResidentChatSlotBody = memo(function ResidentChatSlotBody(props: ResidentChatSlotProps) {
  const {
    slotSessionId,
    slotActive,
    resolved,
    inspectCall,
    usePresentation,
    useInteractionIds,
    useSessions,
    useContextMenu,
    renderSlot,
    fileDrag,
    t,
    viewRequest,
    openView,
    completeViewRequest,
  } = props

  const resolvedRef = useRef(resolved)
  resolvedRef.current = resolved

  const renderScopedSlot = useCallback(((
    name: Parameters<ChatViewSlotProps['renderSlot']>[0],
    owner?: Parameters<ChatViewSlotProps['renderSlot']>[1],
    options?: Parameters<ChatViewSlotProps['renderSlot']>[2],
  ) => (renderSlot as unknown as ChatViewSlotProps['renderSlot'])(name, owner as never, options as never)) as ChatViewSlotProps['renderSlot'], [renderSlot])

  const useSession = useDynamicSnapshotHook(resolved.session, EMPTY_SESSION_SNAPSHOT)
  const useChat = useDynamicSnapshotHook(resolved.chat, EMPTY_CHAT_SNAPSHOT)
  const useConversation = useDynamicSnapshotHook(resolved.conversation, EMPTY_CONVERSATION_SNAPSHOT)
  const useProjection = useDynamicProjectionHook(resolved.projection)
  const useStore = useDynamicSnapshotHook(resolved.store, EMPTY_CHAT_STORE_STATE as never)

  const openFile = useCallback<ChatViewInjected['openFile']>(
    async (path, options) => { await resolvedRef.current.openFile(path, options) },
    [],
  )
  const openExternalLink = useCallback<ChatViewInjected['openExternalLink']>(
    (url) => { resolvedRef.current.openExternalLink(url) },
    [],
  )
  const resolveFilePath = useCallback<ChatViewInjected['resolveFilePath']>(
    (path) => resolvedRef.current.resolveFilePath(path),
    [],
  )
  const dispatchInteraction = useCallback<ChatViewInjected['dispatchInteraction']>(
    (gesture) => resolvedRef.current.dispatchInteraction(gesture),
    [],
  )
  const loadOlder = useCallback<ChatViewInjected['loadOlder']>(
    () => { resolvedRef.current.loadOlder() },
    [],
  )
  const consumeOlder = useCallback<ChatViewInjected['consumeOlder']>(
    () => resolvedRef.current.consumeOlder(),
    [],
  )
  const loadThrough = useCallback<ChatViewInjected['loadThrough']>(
    async (seq) => { await resolvedRef.current.loadThrough(seq) },
    [],
  )
  const forkAt = useCallback<ChatViewInjected['forkAt']>(
    (seq) => { resolvedRef.current.forkAt(seq) },
    [],
  )

  const chatScroll = useMemo<ChatViewInjected['chatScroll']>(
    () => resolved.chatScroll ?? NOOP_CHAT_SCROLL,
    [resolved],
  )
  const loadImage = useMemo<ChatViewInjected['loadImage']>(
    () => resolved.loadImage ?? NOOP_LOAD_IMAGE,
    [resolved],
  )
  const actions = resolved.actions ?? (NOOP_CHAT_ACTIONS as unknown as ChatViewSlotProps['actions'])

  return (
    <ChatView
      {...(props as unknown as ChatViewSlotProps)}
      sessionId={slotSessionId}
      active={slotActive}
      useSession={useSession}
      useChat={useChat}
      useConversation={useConversation}
      useSessions={useSessions}
      useProjection={useProjection}
      usePresentation={usePresentation}
      useInteractionIds={useInteractionIds}
      useContextMenu={useContextMenu}
      useStore={useStore}
      actions={actions}
      renderSlot={renderScopedSlot}
      fileDrag={fileDrag}
      t={t}
      inspectCall={inspectCall}
      viewRequest={slotActive ? viewRequest : null}
      openView={openView}
      completeViewRequest={completeViewRequest}
      openFile={openFile}
      openExternalLink={openExternalLink}
      resolveFilePath={resolveFilePath}
      dispatchInteraction={dispatchInteraction}
      loadOlder={loadOlder}
      consumeOlder={consumeOlder}
      loadThrough={loadThrough}
      loadImage={loadImage}
      chatScroll={chatScroll}
      forkAt={forkAt}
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

  const activeResolved: ResidentChatSessionBinding | undefined = useSyncExternalStore(
    subscribeChatSessions,
    () => resolveChatSession(sessionId),
    () => resolveChatSession(sessionId),
  )

  // Subscribe to the active session's blank flag so blank sessions never allocate
  // or evict LRU slots, yet seamlessly promote to a resident slot once content arrives.
  const activeIsBlank = useDynamicSelector(
    activeResolved?.session,
    EMPTY_SESSION_SNAPSHOT,
    s => s.blank,
  )

  const slotsRef = useRef<ResidentSlotEntry[]>([])
  const tickRef = useRef(0)
  const pendingEvictRef = useRef<Set<SessionId>>(new Set())
  const [, setEvictVersion] = useState(0)

  // Prune any parked slots whose session binding is no longer live.
  const liveSlots: ResidentSlotEntry[] = []
  const resolvedById = new Map<SessionId, ResidentChatSessionBinding>()
  for (const entry of slotsRef.current) {
    const binding = entry.sessionId === activeResolved?.sessionId
      ? activeResolved
      : resolveChatSession(entry.sessionId)
    if (binding !== undefined) {
      liveSlots.push(entry)
      resolvedById.set(entry.sessionId, binding)
    } else {
      pendingEvictRef.current.delete(entry.sessionId)
    }
  }

  // Insert or touch the active non-blank resolved session without reordering existing array items
  // so React never moves resident DOM subtrees during LRU updates. Blank/inactive targets park
  // all existing slots with 0 allocations and 0 evictions.
  const activeId = active && activeResolved !== undefined && !activeIsBlank
    ? activeResolved.sessionId
    : undefined
  if (activeId !== undefined && activeResolved !== undefined) {
    pendingEvictRef.current.delete(activeId)
    const existing = liveSlots.find(entry => entry.sessionId === activeId)
    const nextTick = ++tickRef.current
    if (existing !== undefined) {
      existing.lastUsed = nextTick
    } else {
      liveSlots.push({ sessionId: activeId, lastUsed: nextTick })
      resolvedById.set(activeId, activeResolved)
    }
    // Mark excess oldest non-active slots for idle eviction rather than synchronously
    // unmounting hundreds of DOM nodes inside the switch paint frame.
    let activePoolSize = liveSlots.length - pendingEvictRef.current.size
    while (activePoolSize > MAX_RESIDENT_SESSIONS) {
      let oldestId: SessionId | undefined
      let oldestTick = Infinity
      for (const candidate of liveSlots) {
        if (candidate.sessionId === activeId || pendingEvictRef.current.has(candidate.sessionId)) continue
        if (candidate.lastUsed < oldestTick) {
          oldestTick = candidate.lastUsed
          oldestId = candidate.sessionId
        }
      }
      if (oldestId === undefined) break
      pendingEvictRef.current.add(oldestId)
      activePoolSize -= 1
    }
  }
  slotsRef.current = liveSlots

  const hasPendingEviction = pendingEvictRef.current.size > 0
  useEffect(() => {
    if (!hasPendingEviction) return
    const flushEviction = (): void => {
      if (pendingEvictRef.current.size === 0) return
      const toEvict = pendingEvictRef.current
      slotsRef.current = slotsRef.current.filter(entry => !toEvict.has(entry.sessionId))
      pendingEvictRef.current = new Set()
      setEvictVersion(v => v + 1)
    }
    const win = typeof window !== 'undefined' ? window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number
      cancelIdleCallback?: (id: number) => void
    } : undefined
    if (typeof win?.requestIdleCallback === 'function') {
      const handle = win.requestIdleCallback(flushEviction, { timeout: 200 })
      return () => { win.cancelIdleCallback?.(handle) }
    }
    const timer = setTimeout(flushEviction, 0)
    return () => { clearTimeout(timer) }
  }, [hasPendingEviction, activeId])

  if (liveSlots.length === 0) return null

  return (
    <ChatProgressiveMountContext.Provider value={true}>
      <div className={css.residentHost} data-chat-resident-host="">
        {liveSlots.map((entry) => {
          const binding = resolvedById.get(entry.sessionId)
          if (binding === undefined) return null
          const slotActive = activeId === entry.sessionId
          return (
            <ResidentChatSlot
              {...slotBaseProps}
              viewRequest={slotActive ? viewRequest : null}
              key={entry.sessionId}
              slotSessionId={entry.sessionId}
              slotActive={slotActive}
              resolved={binding}
            />
          )
        })}
      </div>
    </ChatProgressiveMountContext.Provider>
  )
}
