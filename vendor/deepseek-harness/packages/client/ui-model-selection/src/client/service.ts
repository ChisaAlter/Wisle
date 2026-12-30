/**
 * ModelDirectoryResolver (`ctx.modelDirectories`): the root owner of per-session
 * {@link ModelDirectory} instances. Both selection entries (the /model popup
 * and the composer model seat) resolve their session's directory through
 * this service, which is what makes the dual entry one shared state.
 *
 * Per-session storage follows the client service pattern (InputTriggerService /
 * CommandUiRuntime): a lazy service-internal map whose entry is deleted by the
 * owning scope's disposer. The host `dsh-scope` ScopedLayers registry does
 * does not belong here: it derives scope from the host carrier mechanism
 * (object-keyed), while client scopes tag contexts with branded SessionId
 * strings, and it models global+shadow named registries — this is a
 * per-session singleton with no global layer to merge.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import { LOCAL_TARGET_KEY, ModelCatalogDirectory, normalizeTargetKey } from './catalog.ts'
import { ModelDirectory } from './directory.ts'
import {
  buildRelayCatalogSlice, createDefaultRelayBridge, isCatalogKeyForTarget,
  resolveSessionModelOrigin, selectPeerSessionModel, type EnvRegistryLike,
  type ModelSourceInfo, type RelayBridge, type RelayCatalogSlice, type SessionModelOrigin,
} from './model-source.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelDirectories: ModelDirectoryResolver
  }
}

/** Live mutable state in one holder (service methods run behind the caller-ctx tracker). */
interface LiveState {
  /** Directories keyed by Client binding, removed by their scope disposer. */
  readonly directories: WeakMapWithValues<SessionBinding, ModelDirectory>
}

/** The catalog entries one directory snapshot advertises: every group model,
 * plus the current selection's model when its (provider, id) is absent (a
 * custom or relay provider whose catalog lookup failed still serves the model
 * the user picked, and it must remain listable and priceable even when another
 * provider advertises the same model id). */
function catalogOf(
  snapshot: { groups: readonly { id: string; models: readonly { id: string }[] }[]; current: { provider: string; model: string } | null },
): readonly { provider: string; id: string }[] {
  const entries = snapshot.groups.flatMap(group => group.models.map(entry => ({ provider: group.id, id: entry.id })))
  const current = snapshot.current
  if (current !== null && !entries.some(entry => entry.provider === current.provider && entry.id === current.model)) {
    entries.push({ provider: current.provider, id: current.model })
  }
  return entries
}

/** One catalog-union key: a model is remembered per (provider, id), so a
 * custom provider serving the same id as the official route stays priceable
 * instead of being collapsed into whichever provider advertised it first. */
function catalogKey(provider: string, id: string): string {
  return `${provider}\u0000${id}`
}

const EMPTY_RELAY_SLICE: RelayCatalogSlice = Object.freeze({ groups: [], sources: Object.freeze({}), entries: new Map() })

/** Optional runtime dependencies for tests and non-standard hosts. */
export interface ModelDirectoryResolverOptions {
  readonly relayBridge?: RelayBridge | null
  readonly envRegistry?: EnvRegistryLike
}

/** The `ctx.modelDirectories` session model-selection service. */
export class ModelDirectoryResolver extends Service {
  static inject = ['sessions', 'remote', 'remote.session', 'remote.models', 'remote.subagents']

  private readonly live: LiveState = { directories: new WeakMapWithValues() }
  private readonly catalog: ModelCatalogDirectory
  private readonly relayBridge: RelayBridge | null
  private readonly relayStore: SnapshotStore<RelayCatalogSlice>
  private readonly relayGroupLabel: string
  private relayInflight: Promise<void> | undefined
  private relayLastLoadedAt = 0
  private readonly envRegistry: EnvRegistryLike | undefined

  /**
   * Per-`targetKey` union of advertised `(provider, model id)` pairs (Invariant I3).
   * Remote targets never bleed into `'local'` and vice versa.
   */
  private readonly catalogUnionByTarget = new Map<string, Map<string, { provider: string; id: string }>>()

  private unionFor(targetKey: string): Map<string, { provider: string; id: string }> {
    const key = targetKey.trim() || LOCAL_TARGET_KEY
    let map = this.catalogUnionByTarget.get(key)
    if (map === undefined) {
      map = new Map()
      this.catalogUnionByTarget.set(key, map)
    }
    return map
  }

  /** Resolve the owning execution `targetKey` for a session (defaults to `'local'`). */
  resolveTargetKeyForSession(sessionId: SessionId): string {
    const summary = this.ctx.sessions.list.getSnapshot().byId[sessionId]
    if (typeof summary?.target?.targetKey === 'string' && summary.target.targetKey.trim().length > 0) {
      return summary.target.targetKey.trim()
    }
    const registry = (globalThis as {
      readonly __DSH_ENV_REGISTRY__?: {
        readonly resolveSessionTarget?: (id: string) => string | null
      }
    }).__DSH_ENV_REGISTRY__
    const bound = registry?.resolveSessionTarget?.(String(sessionId))
    if (typeof bound === 'string' && bound.trim().length > 0) return bound.trim()
    return LOCAL_TARGET_KEY
  }

  /**
   * Drop a disconnected target's model ids and prevent a late response from publishing them.
   * @param targetKey - Remote target that was replaced or removed.
   */
  disconnectTarget(targetKey: string): void {
    const key = normalizeTargetKey(targetKey)
    if (key === LOCAL_TARGET_KEY) return
    for (const scopeKey of [...this.catalogUnionByTarget.keys()]) {
      if (isCatalogKeyForTarget(scopeKey, key)) this.catalogUnionByTarget.delete(scopeKey)
    }
    this.catalog.disconnect(key)
  }

  /** Expose the target-scoped catalog snapshot for `awaitHydrated` barriers. */
  getCatalogSnapshot(targetKey: string = LOCAL_TARGET_KEY) {
    return this.catalog.getSnapshot(targetKey)
  }

  /** Ensure one target's model catalog is loaded (`status === 'ready'`) and return its snapshot. */
  async loadTargetCatalog(targetKey: string = LOCAL_TARGET_KEY) {
    const key = normalizeTargetKey(targetKey)
    if (this.catalog.getSnapshot(key).status !== 'ready') {
      await this.catalog.load(key)
    }
    await this.rememberHostCatalog(key)
    return this.catalog.getSnapshot(key)
  }

  /** Invalidate and await reloading one target's model catalog explicitly (e.g. after switching targets). */
  async refreshTargetCatalog(targetKey: string) {
    const key = normalizeTargetKey(targetKey)
    this.catalog.refresh(key)
    await this.catalog.load(key)
    await this.rememberHostCatalog(key)
    return this.catalog.getSnapshot(key)
  }

  /**
   * @param ctx - owning root context (the service registers itself as `models`).
   * @param options - optional relay bridge, EnvironmentRegistry and test hooks.
   */
  constructor(ctx: Context, options: ModelDirectoryResolverOptions = {}) {
    super(ctx, 'modelDirectories')
    this.envRegistry = options.envRegistry ?? (globalThis as { readonly __DSH_ENV_REGISTRY__?: EnvRegistryLike }).__DSH_ENV_REGISTRY__
    this.catalog = new ModelCatalogDirectory(ctx, {
      ...(options.envRegistry !== undefined ? { envRegistry: options.envRegistry } : {}),
    })
    this.relayBridge = options.relayBridge !== undefined ? options.relayBridge : createDefaultRelayBridge()
    const localeService = (ctx as { locale?: { bind?: (ns: string) => (key: string) => string } }).locale
    const fallbackLabel = localeService?.bind?.('model')?.('group.relay') || ''
    this.relayGroupLabel = fallbackLabel
    this.relayStore = createSnapshotStore<RelayCatalogSlice>(EMPTY_RELAY_SLICE)
    void this.catalog.load().catch(() => { /* selectors expose the shared error */ })
    ctx.on('connection/reset', () => {
      this.catalog.resetGeneration()
      this.relayLastLoadedAt = 0
      for (const directory of this.live.directories.values) directory.resetConnected()
    })
    const refresh = (): void => {
      this.catalog.refresh()
      this.relayLastLoadedAt = 0
      void this.refreshRelayModels(true)
      for (const directory of this.live.directories.values) {
        directory.load().catch(() => undefined)
      }
      void this.rememberHostCatalog()
    }
    ctx.remote.$on('llm/adapters-updated', refresh)
    ctx.remote.$on('llm/models-updated', refresh)
    ctx.remote.$on('settings/document-updated', refresh)
    ctx.remote.$on('credentials/record-updated', refresh)
    ctx.remote.$on('credentials/reference-updated', refresh)
    void this.rememberHostCatalog()
    void this.refreshRelayModels()
  }

  /**
   * Resolve a session's executable model origin (local/cloud target or native peer source).
   * @param sessionId - owning session.
   * @returns session model origin with isolated catalog cache key.
   */
  resolveModelOriginForSession(sessionId: SessionId): SessionModelOrigin {
    const targetKey = this.resolveTargetKeyForSession(sessionId)
    const summary = this.ctx.sessions.list.getSnapshot().byId[sessionId]
    const rawTarget = summary === undefined ? undefined : summary.target
    const targetWithNative = rawTarget as { nativeSessionId?: unknown } | undefined
    return resolveSessionModelOrigin({
      sessionId: String(sessionId),
      targetKey,
      summary: { target: targetWithNative ? { nativeSessionId: targetWithNative.nativeSessionId } : null },
      registryNativeSessionId: this.envRegistry?.nativeSessionId?.(String(sessionId)) ?? null,
    })
  }

  /**
   * Load online relay model entries from Seam C's bridge into the shared relay slice.
   * @param force - bypass the short freshness window and refetch.
   * @returns promise settled once the slice is published (or skipped).
   */
  async refreshRelayModels(force = false): Promise<void> {
    if (this.relayBridge === null) return
    if (this.relayInflight !== undefined) return this.relayInflight
    if (!force && this.relayLastLoadedAt > 0 && Date.now() - this.relayLastLoadedAt < 10_000) return
    const bridge = this.relayBridge
    const operation = bridge.list().then((entries) => {
      this.relayLastLoadedAt = Date.now()
      this.relayStore.set(buildRelayCatalogSlice(entries, this.relayGroupLabel))
    }).catch(() => { /* native catalog remains available when relay list fails */ }).finally(() => {
      if (this.relayInflight === operation) this.relayInflight = undefined
    })
    this.relayInflight = operation
    return operation
  }

  /**
   * Seed the fiber-level union from the host-scoped catalog (the same groups
   * `session.models` returns, without a per-session selection), so the
   * settings-row price panel lists a newly added provider even when no session
   * directory has loaded it yet. Best-effort: a not-yet-connected remote or a
   * provider that finished registering after this read leaves
   * session-directory publishes as the fallback, and the next invalidation
   * retries.
   */
  private async rememberHostCatalog(targetKey: string = LOCAL_TARGET_KEY): Promise<void> {
    try {
      const catalog = await this.catalog.load(targetKey)
      if (this.catalog.getSnapshot(targetKey).value !== catalog) return
      const union = this.unionFor(targetKey)
      for (const group of catalog.groups) {
        for (const model of group.models) {
          const key = catalogKey(group.id, model.id)
          if (!union.has(key)) {
            union.set(key, { provider: group.id, id: model.id })
          }
        }
      }
    } catch {
      // The remote is not connected yet or the host refused; session-directory
      // publishes remain the fallback source and the next invalidation retries.
    }
  }

  /**
   * Models every advertised (provider, id) pair for `targetKey` (or union across
   * all tracked targets when omitted, for the root-scope price settings row).
   * @param targetKey - optional target scope to isolate results.
   * @returns the union of advertised models; empty when nothing has loaded yet.
   */
  catalogModelIds(targetKey?: string): readonly { provider: string; id: string }[] {
    const models: { provider: string; id: string }[] = []
    const pushUnique = (entry: { provider: string; id: string }): void => {
      if (!models.some(model => model.provider === entry.provider && model.id === entry.id)) {
        models.push(entry)
      }
    }
    if (targetKey !== undefined) {
      for (const entry of this.unionFor(targetKey).values()) pushUnique(entry)
    } else {
      for (const union of this.catalogUnionByTarget.values()) {
        for (const entry of union.values()) pushUnique(entry)
      }
    }
    for (const directory of this.live.directories.values) {
      if (targetKey !== undefined && directory.catalogKey !== targetKey) continue
      for (const group of directory.store.getSnapshot().groups) {
        for (const entry of group.models) {
          pushUnique({ provider: group.id, id: entry.id })
        }
      }
    }
    return models
  }

  /** Fold one directory's groups plus its current selection into its target-scoped union. */
  private rememberCatalog(
    targetKey: string,
    groups: readonly {
      id: string
      models: readonly { id: string }[]
    }[],
    current: { provider: string; model: string } | null,
  ): void {
    const union = this.unionFor(targetKey)
    for (const group of groups) {
      for (const entry of group.models) {
        const key = catalogKey(group.id, entry.id)
        if (!union.has(key)) {
          union.set(key, { provider: group.id, id: entry.id })
        }
      }
    }
    if (current !== null && !union.has(catalogKey(current.provider, current.model))) {
      union.set(catalogKey(current.provider, current.model), { provider: current.provider, id: current.model })
    }
  }

  /**
   * Resolve the per-session shared directory (lazy; the scope disposer
   * removes and disposes it). Unknown sessions fail loud.
   * @param sessionId - the owning session.
   * @returns the resident directory both entries share.
   */
  directoryFor(sessionId: SessionId): ModelDirectory {
    const { live } = this
    const sessions = this.ctx.sessions
    const actx = sessions.scope(sessionId)
    if (actx === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no scope`)
    const binding = sessions.binding(sessionId)
    if (binding === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no binding`)
    const existing = live.directories.get(binding)
    if (existing !== undefined) return existing
    const targetKey = this.resolveTargetKeyForSession(sessionId)
    const origin = this.resolveModelOriginForSession(sessionId)
    if (origin.kind === 'peer') this.catalog.registerPeerOrigin(origin)
    const runsOnLocalHarness = origin.kind === 'target' && origin.targetKey === LOCAL_TARGET_KEY
    const relaySlice = runsOnLocalHarness ? this.relayStore : undefined
    const directory = new ModelDirectory(
      (selection) => {
        if (origin.kind === 'peer') return selectPeerSessionModel(origin, selection, this.envRegistry)
        const address = sessions.subagentAddress(sessionId)
        return address === undefined
          ? this.ctx.remote.session.selectModel({ sessionId, ...selection })
          : this.ctx.remote.subagents.selectModelByUser({
            childSessionId: sessionId, ...selection,
          })
      },
      sessionId,
      () => sessions.subagentAddress(sessionId),
      this.catalog,
      binding.session.projections.faceOf('modelSelection'),
      () => binding.session.getSnapshot().blank,
      (name, attributes) => this.ctx.get('productAnalytics')?.track(name, attributes),
      targetKey,
      {
        catalogKey: origin.catalogKey,
        origin,
        ...(relaySlice !== undefined ? {
          relaySlice,
          onLoad: () => { void this.refreshRelayModels() },
        } : {}),
        resolveRelayRoute: (selection, source) => this.resolveRelayRoute(selection, source),
      },
    )
    live.directories.set(binding, directory)
    const conversation = this.ctx.get('conversation')
    if (conversation !== undefined) {
      const publish = (): void => {
        if (sessions.binding(sessionId) !== binding) return
        const snapshot = directory.store.getSnapshot()
        conversation.modelFacts.set(sessionId, { provider: snapshot.current?.provider ?? null })
        conversation.modelCatalog?.set(sessionId, catalogOf(snapshot))
        this.rememberCatalog(directory.catalogKey, snapshot.groups, snapshot.current)
      }
      publish()
      actx.effect(() => {
        const stop = directory.store.subscribe(publish)
        return () => {
          stop()
          const current = sessions.binding(sessionId)
          if (current !== undefined && current !== binding && live.directories.get(current) !== undefined) return
          conversation.modelFacts.set(sessionId, { provider: null })
          conversation.modelCatalog?.set(sessionId, [])
        }
      }, 'ui-model-selection: model facts')
    }
    actx.effect(() => () => {
      directory.dispose()
      live.directories.delete(binding)
    }, 'ui-model-selection: session directory')
    return directory
  }

  private async resolveRelayRoute(
    _selection: ModelSelection,
    source: ModelSourceInfo,
  ): Promise<{ provider: string; model: string }> {
    const entry = source.entry
    if (this.relayBridge === null || entry === undefined) {
      throw Object.assign(new Error('Relay route unavailable'), { code: 'MODEL_RELAY_UNAVAILABLE' })
    }
    return this.relayBridge.resolveHarnessRoute(entry)
  }
}
