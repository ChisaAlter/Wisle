/**
 * Root-surface Session binding resolver and React hooks for resident
 * ConversationSurface components (`main.conversation`, `conversation.header`,
 * `conversation.content`, `conversation.composer.bar`).
 *
 * Because those main skeleton entries run at `scope: 'root'`, they never
 * remount when the active Session changes. Instead, they subscribe to their
 * target Session's observables through this resolver using stable hooks whose
 * hook-call order stays constant across `undefined <-> SessionA <-> SessionB`.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react'
import type { SessionSnapshot, UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HostObservable, SessionMaybeStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MaybeSnapshotSelectorHook, ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ComposerBlock } from '../contract/composer-blocks.ts'
import type { ComposerKeyboard, DraftSnapshot, EditSelection } from '../contract/draft-editor.ts'
import type { DraftAttachmentId, InputActions, InputNotice, InputState } from '../contract/input.ts'
import type { ConversationSnapshot } from '../contract/snapshot.ts'
import type { ComposerAttachment, ConversationStore, ConvViewOwnerProps, NextPromptRequestOptions } from '../contract/slots.ts'
import type { NextPromptResult } from '../../next-prompt-contract.ts'

type RemoteEndpoint = Parameters<SessionMaybeStandardProps['useAccess']>[0]

/** Per-session Conversation store instance shared by resident body and session header. */
export type ConversationStoreInstance = ReturnType<ConversationStore['create']>

/**
 * Broadcasts the active surface's resolved SessionId from resident ConversationContent
 * down to local `views` overrides (including embedded `ui-subagent` / `ReviewChat`
 * hosts that invoke `renderSlot('conversation.session', { view: 'chat' })` without
 * forwarding a `sessionId` prop).
 */
export const SurfaceSessionIdContext = createContext<SessionId | undefined | null>(null)

/** Null means outside a surface. An unbound embedded surface must not resolve the main Session. */
export function useSurfaceSessionIdContext(): SessionId | undefined | null {
  return useContext(SurfaceSessionIdContext)
}

/** Per-session composer bar operations resolved dynamically by a resident InputBar. */
export interface SurfaceComposerSessionFace {
  readonly keyboard: ComposerKeyboard
  readonly requestNextPrompt: (signal: AbortSignal, options?: NextPromptRequestOptions) => Promise<NextPromptResult>
  readonly addFiles: (files: readonly File[], directories?: ReadonlySet<File>) => string | null
  readonly removeAttachment: (id: DraftAttachmentId) => void
  readonly resolveDraftAttachments: (ids: readonly DraftAttachmentId[]) => readonly ComposerAttachment[]
  readonly retryFileUpload: (id: DraftAttachmentId) => void
  readonly toggleCommandMenu: ((selection: EditSelection) => void) | undefined
  readonly stop: () => void
  readonly retry: (failureSeq: SessionSeq) => void
  readonly notices: ObservableSnapshot<InputNotice | null>
  readonly lexicon: ObservableSnapshot<ReadonlyMap<'/' | '@', readonly string[]>>
  readonly menuLauncher: ObservableSnapshot<string | null>
}

/** Per-session observables resolved for a resident ConversationSurface. */
export interface SurfaceSessionSources {
  readonly sessionId: SessionId
  readonly session: HostObservable<SessionSnapshot>
  readonly conversation: HostObservable<ConversationSnapshot>
  readonly input: HostObservable<InputState>
  readonly inputActions: InputActions
  readonly projection: (key: string) => HostObservable<unknown> | undefined
  readonly access: (action: RemoteEndpoint) => HostObservable<boolean> | undefined
  readonly composerBlock: ObservableSnapshot<ComposerBlock | undefined>
  readonly composerBar: SurfaceComposerSessionFace
  readonly conversationStore: ConversationStoreInstance
  readonly bindDraftPersistence: (write: (draft: DraftSnapshot) => void) => () => void
  readonly openView: ConvViewOwnerProps['openView']
  readonly inspectCall: NonNullable<ConvViewOwnerProps['inspectCall']>
  readonly inspectRequest: NonNullable<ConvViewOwnerProps['inspectRequest']>
}

/** Root-scoped service bridge injected into resident ConversationSurface entries. */
export interface SurfaceSessionResolver {
  /** Observable current main session id (from `ctx.uiSession.adapter.current`). */
  readonly mainSessionId: HostObservable<SessionId | undefined>
  /** Resolve cached per-session sources for `sessionId`, or undefined when absent/unbound. */
  resolve(sessionId: SessionId | undefined): SurfaceSessionSources | undefined
  /** Subscribe to binding availability changes (when a session binding materializes or retires). */
  subscribeBindings(listener: () => void): () => void
  /** Move draft text and attachments from `fromId` to `nextId`. */
  moveDraft(fromId: SessionId | undefined, nextId: SessionId): void
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {}

/** Subscribe to an optional HostObservable with selector + equality, safe across source swaps. */
export function useOptionalObservable<T, S>(
  source: HostObservable<T> | undefined,
  selector: (value: T) => S,
  equal: (left: S, right: S) => boolean = Object.is,
): S | undefined {
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalRef = useRef(equal)
  equalRef.current = equal
  const cacheRef = useRef<{
    hasValue: boolean
    source: HostObservable<T> | undefined
    raw: T | undefined
    selected: S | undefined
  }>({ hasValue: false, source: undefined, raw: undefined, selected: undefined })

  const subscribe = useCallback(
    (listener: () => void) => source === undefined ? NOOP_SUBSCRIBE() : source.subscribe(listener),
    [source],
  )
  const getSnapshot = useCallback((): S | undefined => {
    if (source === undefined) {
      cacheRef.current = { hasValue: true, source: undefined, raw: undefined, selected: undefined }
      return undefined
    }
    const raw = source.getSnapshot()
    const cache = cacheRef.current
    if (cache.hasValue && cache.source === source && Object.is(cache.raw, raw)) {
      return cache.selected
    }
    const next = selectorRef.current(raw)
    if (cache.hasValue && cache.source === source && cache.selected !== undefined && equalRef.current(cache.selected, next)) {
      cache.raw = raw
      return cache.selected
    }
    cacheRef.current = { hasValue: true, source, raw, selected: next }
    return next
  }, [source])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Create a stable MaybeSnapshotSelectorHook over a dynamically resolved optional source. */
export function useDynamicMaybeHook<T>(
  source: HostObservable<T> | undefined,
  fallback?: MaybeSnapshotSelectorHook<T>,
): MaybeSnapshotSelectorHook<T> {
  const sourceRef = useRef(source)
  sourceRef.current = source
  const fallbackRef = useRef(fallback)
  fallbackRef.current = fallback

  return useCallback(<S,>(
    selector: (snapshot: T) => S,
    equal?: (left: S, right: S) => boolean,
  ): S | undefined => {
    const activeFallback = fallbackRef.current
    // Keep hook call count identical: always call useOptionalObservable or always call fallback.
    // Callers in production always pass `source` (fallback is undefined); unit tests passing
    // legacy `useSession`/`useInput` props always pass `fallback` (source is undefined).
    if (activeFallback !== undefined) {
      return activeFallback(selector, equal)
    }
    return useOptionalObservable(sourceRef.current, selector, equal)
  }, [])
}

/** Resolve the live main session id when `explicitSessionId` is not provided by a test/parent. */
export function useResolvedSurfaceSessionId(
  resolver: SurfaceSessionResolver | undefined,
  explicitSessionId: SessionId | undefined,
  useMainFallback: boolean,
): SessionId | undefined {
  const mainId = useSyncExternalStore(
    useCallback(
      (listener: () => void) => (useMainFallback && resolver !== undefined)
        ? resolver.mainSessionId.subscribe(listener)
        : NOOP_SUBSCRIBE(),
      [resolver, useMainFallback],
    ),
    () => (useMainFallback && resolver !== undefined ? resolver.mainSessionId.getSnapshot() : undefined),
    () => (useMainFallback && resolver !== undefined ? resolver.mainSessionId.getSnapshot() : undefined),
  )
  return explicitSessionId !== undefined ? explicitSessionId : mainId
}

/** Resolve `SurfaceSessionSources` reactively as bindings appear or retire. */
export function useResolvedSurfaceSources(
  resolver: SurfaceSessionResolver | undefined,
  sessionId: SessionId | undefined,
): SurfaceSessionSources | undefined {
  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => resolver === undefined ? NOOP_SUBSCRIBE() : resolver.subscribeBindings(listener),
      [resolver],
    ),
    () => resolver?.resolve(sessionId),
    () => resolver?.resolve(sessionId),
  )
}

const IDENTITY = <T,>(value: T): T => value

/** Build a hook-order-safe `useProjection` over a dynamically resolved Session projection family. */
export function useDynamicProjection(
  projectionResolver: ((key: string) => HostObservable<unknown> | undefined) | undefined,
  legacyUseProjection?: UseProjection,
): UseProjection {
  const resolverRef = useRef(projectionResolver)
  resolverRef.current = projectionResolver
  const legacyRef = useRef(legacyUseProjection)
  legacyRef.current = legacyUseProjection

  return useCallback(((
    key: string,
    selector?: (value: unknown) => unknown,
    equal?: (left: unknown, right: unknown) => boolean,
  ): unknown => {
    const legacy = legacyRef.current
    if (legacy !== undefined) {
      return (legacy as (k: string, s?: unknown, e?: unknown) => unknown)(key, selector, equal)
    }
    const source = resolverRef.current?.(key)
    return useOptionalObservable(source, selector ?? IDENTITY, equal)
  }) as UseProjection, [])
}

/** Build a hook-order-safe `useAccess` over a dynamically resolved Session access family. */
export function useResolvedSessionAccess(
  accessResolver: ((action: RemoteEndpoint) => HostObservable<boolean> | undefined) | undefined,
  legacyUseAccess?: (action: RemoteEndpoint) => boolean | undefined,
): (action: RemoteEndpoint) => boolean | undefined {
  const resolverRef = useRef(accessResolver)
  resolverRef.current = accessResolver
  const legacyRef = useRef(legacyUseAccess)
  legacyRef.current = legacyUseAccess

  return useCallback((action: RemoteEndpoint): boolean | undefined => {
    const legacy = legacyRef.current
    if (legacy !== undefined) return legacy(action)
    const source = resolverRef.current?.(action)
    return useOptionalObservable(source, IDENTITY)
  }, [])
}

/** Keep a ref synced with the latest callback for embedded scope bridging. */
export function useEmbeddedScopeReporter(
  sessionId: SessionId | undefined,
  onSession: ((sessionId: SessionId | undefined) => void) | undefined,
): void {
  const onSessionRef = useRef(onSession)
  onSessionRef.current = onSession
  useEffect(() => {
    onSessionRef.current?.(sessionId)
  }, [sessionId])
}
