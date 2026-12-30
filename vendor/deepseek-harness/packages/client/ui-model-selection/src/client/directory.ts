/**
 * Per-session model directory: the ONE state both selection entries share.
 * The /model popup and composer seat combine one origin-scoped Host catalog
 * with the Session's durable selection projection, then submit through the
 * matching execution endpoint. A switch made in either entry updates this state.
 */
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { TrackProductEvent } from '@deepseek-ai/dsh-client-product-analytics/client'
import type {
  ModelSelection, SessionSelectModelValue,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalogFailure, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ObservableSnapshot, SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LOCAL_TARGET_KEY, type ModelCatalogDirectory } from './catalog.ts'
import {
  classifyModelError, isInternalRelayProviderId, modelFailureResult, modelSourceKey, nativeModelSources,
  withoutInternalRelayGroups, type ModelErrorKind, type ModelSourceInfo,
  type RelayCatalogSlice, type SessionModelOrigin,
} from './model-source.ts'

/** Directory snapshot both entries render from. */
export interface ModelDirectoryState {
  /** Saved selection, retained even when its provider or model leaves the catalog. */
  current: ModelSelection | null
  /** Saved effort caption retained when the selected model is unavailable. */
  retainedEffort?: string
  /** Whether the current selection is present in the available catalog; null while unresolved. */
  routable: boolean | null
  /** Successfully loaded provider groups (last good load), without internal relay routes, plus relay source groups. */
  groups: readonly ModelProviderGroup[]
  /** Provider-local failures from the last load; usable groups stay usable. */
  failures: readonly ModelCatalogFailure[]
  /** Lifecycle of the in-flight operation. */
  status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  /** Selection submitted by the latest `select` until it settles; null otherwise. */
  pending: ModelSelection | null
  /** Whole-request or selection failure summary; null when none. Never rendered raw as UI copy. */
  error: string | null
  /** Structured failure category mapped to localized UI copy. */
  errorKind?: ModelErrorKind | null
  /** Source and availability metadata by `${provider}\0${model}` key. */
  sources?: Readonly<Record<string, ModelSourceInfo>>
  /** Whether this directory belongs to a peer-origin (`peer~`) session. */
  isPeer?: boolean
}

/** Optional origin and relay-source dependencies for a session directory. */
export interface ModelDirectoryExtras {
  /** Catalog cache bucket key (defaults to `targetKey`; peer scope key for peer sessions). */
  readonly catalogKey?: string
  /** Resolved session model origin. */
  readonly origin?: SessionModelOrigin
  /** Observable relay catalog slice for local sessions (omit for peer sessions). */
  readonly relaySlice?: ObservableSnapshot<RelayCatalogSlice>
  /** Resolve a chosen relay row to its local Harness provider/model route via Seam C. */
  readonly resolveRelayRoute?: (
    selection: ModelSelection,
    source: ModelSourceInfo,
  ) => Promise<{ readonly provider: string; readonly model: string }>
  /** Non-blocking hook invoked on directory load to refresh relay entries. */
  readonly onLoad?: () => void
}

/**
 * Whether a Session offers model selection: ordinary Sessions and continuable subagents do.
 * @param address - direct-parent address for a child, absent for an ordinary Session.
 * @returns whether the /model popup and composer seat may load and submit choices.
 */
export function modelSelectable(address: SubagentAddress | undefined): boolean {
  return address === undefined || address.mode === 'continuable'
}

/** One session's shared directory controller; disposed with the session scope. */
export class ModelDirectory {
  /** The shared snapshot both entries render from (uSES-safe store). */
  readonly store: SnapshotStore<ModelDirectoryState> = createSnapshotStore<ModelDirectoryState>({
    current: null, routable: null, groups: [], failures: [], status: 'idle', pending: null, error: null,
  })
  /** Catalog cache scope key backing this directory. */
  readonly catalogKey: string

  /** Latest selection operation wins; an older response never overwrites a newer one. */
  private generation = 0
  private disposed = false
  /** Catalog facts stay unknown until this session asks; an eager Host catalog must not guess a route. */
  private started = false
  private readonly unsubscribeCatalog: () => void
  private readonly unsubscribeSelection: () => void
  private readonly unsubscribeRelay: (() => void) | undefined
  private readonly relayDisplayByNative = new Map<string, ModelSelection>()
  private readonly extras: ModelDirectoryExtras

  /**
   * @param selectModel - submit a choice through this Session's owning Remote service or peer route.
   * @param sessionId - the owning session.
   * @param address - direct-parent address for a child, absent for an ordinary Session.
   * @param catalog - origin-scoped catalog directory.
   * @param projected - durable model selection projected from Session history.
   * @param isBlank - whether this Session has no first message yet.
   * @param track - desktop-only callback after a successful user selection.
   * @param targetKey - owning execution target key.
   * @param extras - optional catalog scope key, peer origin and relay source bindings.
   */
  constructor(
    private readonly selectModel: (
      selection: ModelSelection,
    ) => Promise<RemoteResult<SessionSelectModelValue>>,
    private readonly sessionId: SessionId,
    private readonly address: () => SubagentAddress | undefined,
    private readonly catalog: ModelCatalogDirectory,
    private readonly projected: ObservableSnapshot<unknown>,
    private readonly isBlank: () => boolean,
    private readonly track?: TrackProductEvent,
    readonly targetKey: string = LOCAL_TARGET_KEY,
    extras: ModelDirectoryExtras = {},
  ) {
    this.extras = extras
    this.catalogKey = extras.catalogKey ?? targetKey
    this.unsubscribeCatalog = catalog.getStore(this.catalogKey).subscribe(() => { this.syncInputs() })
    this.unsubscribeSelection = projected.subscribe(() => { this.syncInputs() })
    this.unsubscribeRelay = extras.relaySlice?.subscribe(() => { this.syncInputs() })
    this.syncInputs()
  }

  /** Return the resolved routable model id for `awaitHydrated` checks, or null if unresolved. */
  getResolvedModelId(expectedTargetKey?: string): string | null {
    if (expectedTargetKey !== undefined && expectedTargetKey !== this.targetKey) return null
    const snap = this.store.getSnapshot()
    if (snap.status !== 'ready' || snap.routable !== true || snap.current === null) return null
    return snap.current.model
  }

  /**
   * Ensure the session's scoped available catalog is loaded.
   * @returns the fresh directory value.
   */
  async load(): Promise<ModelDirectoryState> {
    this.assertAvailable()
    this.started = true
    // Publish from an already-ready catalog before awaiting a refresh so a
    // synchronous `load()` caller sees `current` immediately. Do not guess a
    // route in the constructor — `started` stays false until this call.
    this.syncInputs()
    this.extras.onLoad?.()
    await this.catalog.load(this.catalogKey)
    this.syncInputs()
    return this.store.getSnapshot()
  }

  /**
   * Select the complete provider/model/reasoning selection. Relay rows resolve
   * to their local Harness route first, then submit through the session's
   * execution endpoint. Failures surface with structured `errorKind` metadata
   * and return with the operation so each entry can present localized copy.
   * @param selection - provider or virtual group id, model id, and optional effort.
   * @returns the selection outcome, including the original Remote failure.
   */
  async select(selection: ModelSelection): Promise<RemoteResult<void>> {
    this.assertAvailable()
    this.started = true
    const previousSnap = this.store.getSnapshot()
    const source = previousSnap.sources?.[modelSourceKey(selection.provider, selection.model)]
    if (source?.available === false) {
      const failure = modelFailureResult('source-offline')
      this.store.update((s) => {
        s.status = 'error'
        s.pending = null
        s.error = failure.error.message
        s.errorKind = 'source-offline'
      })
      return failure
    }
    const previous = previousSnap.current
    const previousEffort = previous?.reasoningEffort ?? (previous === null ? undefined : this.catalog.reasoningFor(previous, this.catalogKey)?.defaultEffort)
    const nextEffort = selection.reasoningEffort ?? this.catalog.reasoningFor(selection, this.catalogKey)?.defaultEffort
    const generation = ++this.generation
    this.store.update((s) => { s.status = 'selecting'; s.pending = selection; s.error = null; s.errorKind = null })

    let targetSelection = selection
    if (source?.kind === 'relay') {
      try {
        if (this.extras.resolveRelayRoute === undefined) {
          throw Object.assign(new Error('Relay route unavailable'), { code: 'MODEL_RELAY_UNAVAILABLE' })
        }
        const route = await this.extras.resolveRelayRoute(selection, source)
        targetSelection = {
          provider: route.provider,
          model: route.model,
          ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
        }
        this.relayDisplayByNative.set(modelSourceKey(route.provider, route.model), selection)
      } catch (error) {
        const kind = classifyModelError(error, { operation: 'select' }).kind
        const failure = modelFailureResult(kind)
        if (!this.disposed && generation === this.generation) {
          this.store.update((s) => {
            s.status = 'error'
            s.pending = null
            s.error = failure.error.message
            s.errorKind = kind
          })
        }
        return failure
      }
    }

    const result = await this.selectModel(targetSelection)
    if (this.disposed || generation !== this.generation) {
      return result.ok ? { ok: true, value: undefined } : result
    }
    if (!result.ok) {
      const kind = classifyModelError(result.error, { operation: 'select' }).kind
      this.store.update((s) => {
        s.status = 'error'
        s.pending = null
        s.error = `${result.error.code}: ${result.error.message}`
        s.errorKind = kind
      })
      return result
    }
    if (previous !== null) {
      const from = `${previous.provider}/${previous.model}`
      const to = `${selection.provider}/${selection.model}`
      if (from !== to) this.track?.('model_switch', { ...this.isBlank() ? {} : { session_id: this.sessionId }, switch_from: from, switch_to: to })
      if (from === to && previousEffort !== nextEffort) this.track?.('thinking_level_switch', {
        ...this.isBlank() ? {} : { session_id: this.sessionId }, model_name: to, switch_from: previousEffort ?? 'default', switch_to: nextEffort ?? 'default',
      })
    }
    this.store.update((s) => { s.status = 'ready'; s.pending = null; s.error = null; s.errorKind = null })
    this.syncInputs()
    return { ok: true, value: undefined }
  }

  /**
   * Invalidate an in-flight selection response from the previous Host generation.
   */
  resetConnected(): void {
    if (this.disposed) return
    ++this.generation
    this.store.update((state) => {
      if (state.status === 'selecting') state.status = 'idle'
      state.pending = null
      state.error = null
      state.errorKind = null
    })
    this.syncInputs()
  }

  /** Scope teardown: late settlements lose write access to the store. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeSelection()
    this.unsubscribeCatalog()
    this.unsubscribeRelay?.()
  }

  private assertAvailable(): void {
    if (!modelSelectable(this.address())) {
      throw new Error('model selection is unavailable for addressed subagent sessions')
    }
  }

  private relayDisplayFor(selection: ModelSelection, relayGroups: readonly ModelProviderGroup[]): ModelSelection | null {
    const remembered = this.relayDisplayByNative.get(modelSourceKey(selection.provider, selection.model))
    if (remembered !== undefined) return remembered
    if (!isInternalRelayProviderId(selection.provider)) return null
    for (const group of relayGroups) {
      for (const model of group.models) {
        if (model.id === selection.model) return { provider: group.id, model: model.id }
      }
    }
    return null
  }

  private syncInputs(): void {
    if (this.disposed || !this.started) return
    const catalog = this.catalog.getStore(this.catalogKey).getSnapshot()
    const isPeer = this.extras.origin?.kind === 'peer'
    const relaySlice = isPeer ? undefined : this.extras.relaySlice?.getSnapshot()
    const relayGroups = relaySlice?.groups ?? []
    const nativeGroups = catalog.value?.groups ?? []
    const displayGroups = [...withoutInternalRelayGroups(nativeGroups), ...relayGroups]
    const sources: Record<string, ModelSourceInfo> = {
      ...nativeModelSources(nativeGroups),
      ...relaySlice?.sources ?? {},
    }
    const projected = modelSelectionProjection(this.projected.getSnapshot())
    const defaultSelection = this.address() === undefined
      ? catalog.value?.default
      : undefined
    const intended = projected?.next ?? defaultSelection
    const reasoning = intended === undefined ? undefined : this.catalog.reasoningFor(intended, this.catalogKey)
    const effort = intended?.reasoningEffort ?? reasoning?.defaultEffort
    const retainedEffort = effort === undefined ? undefined
      : reasoning?.efforts.find(level => level.id === effort)?.name ?? effort
    if (catalog.status !== 'ready' || catalog.value === null || projected === undefined) {
      this.store.set({
        current: catalog.value === null ? null : this.store.getSnapshot().current,
        ...retainedEffort === undefined ? {} : { retainedEffort },
        routable: null,
        groups: displayGroups,
        failures: catalog.value?.failures ?? [],
        status: catalog.status === 'error' ? 'error' : 'loading',
        pending: this.store.getSnapshot().pending,
        error: catalog.error,
        errorKind: catalog.status === 'error'
          ? classifyModelError({ message: catalog.error ?? '' }, { operation: 'load' }).kind
          : null,
        sources,
        isPeer,
      })
      return
    }
    const isRoutableInTarget = (candidate: ModelSelection | undefined): boolean => (
      candidate !== undefined
      && displayGroups.some(group => group.id === candidate.provider
        && group.models.some(model => model.id === candidate.model))
    )
    let selection = projected.next ?? defaultSelection
    if (selection !== undefined && relayGroups.length > 0) {
      selection = this.relayDisplayFor(selection, relayGroups) ?? selection
    }
    let routable = isRoutableInTarget(selection)
    // Invariant I3: when a session moved across targets and its previous model is
    // absent from the destination target's catalog, map explicitly to the target's
    // routable default model instead of locking in an unroutable/loading state.
    if (!routable && this.targetKey !== LOCAL_TARGET_KEY && isRoutableInTarget(defaultSelection)) {
      selection = defaultSelection
      routable = true
    }
    const resolvedReasoning = selection === undefined ? undefined : this.catalog.reasoningFor(selection, this.catalogKey)
    const resolvedEffort = selection?.reasoningEffort ?? resolvedReasoning?.defaultEffort
    const finalRetainedEffort = resolvedEffort === undefined ? undefined
      : resolvedReasoning?.efforts.find(level => level.id === resolvedEffort)?.name ?? resolvedEffort
    this.store.set({
      current: selection ?? null,
      ...finalRetainedEffort === undefined ? {} : { retainedEffort: finalRetainedEffort },
      routable,
      groups: displayGroups,
      failures: catalog.value.failures,
      status: this.store.getSnapshot().status === 'selecting'
        ? 'selecting'
        : 'ready',
      pending: this.store.getSnapshot().pending,
      error: null,
      errorKind: null,
      sources,
      isPeer,
    })
  }
}

function modelSelectionProjection(value: unknown): ModelSelectionProjection | undefined {
  return value === undefined ? undefined : value as ModelSelectionProjection
}
