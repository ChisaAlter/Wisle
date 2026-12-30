/** Per-targetKey model catalogs isolated across Local, Primary Cloud, Peer, and Other Cloud. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  fetchPeerSessionCatalog, isCatalogKeyForTarget, type EnvRegistryLike, type SessionModelOrigin,
} from './model-source.ts'

export const LOCAL_TARGET_KEY = 'local'

type PeerModelOrigin = Extract<SessionModelOrigin, { kind: 'peer' }>

/** Optional origin-specific catalog fetchers and registry override. */
export interface ModelCatalogDirectoryOptions {
  readonly envRegistry?: EnvRegistryLike
  readonly fetchPeerCatalog?: (origin: PeerModelOrigin) => Promise<ModelCatalog>
}

/** Observable lifecycle of one target-scoped model catalog. */
export interface ModelCatalogState {
  value: ModelCatalog | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
}

interface TargetCatalogBucket {
  readonly store: SnapshotStore<ModelCatalogState>
  readonly reasoning: Map<string, ModelProviderGroup['models'][number]['reasoning']>
  generation: number
  inflight: Promise<ModelCatalog> | undefined
}

export function normalizeTargetKey(targetKey?: string): string {
  return typeof targetKey === 'string' && targetKey.trim().length > 0
    ? targetKey.trim()
    : LOCAL_TARGET_KEY
}

function isModelCatalogShape(value: unknown): value is ModelCatalog {
  return typeof value === 'object' && value !== null && Array.isArray((value as ModelCatalog).groups)
}

/** Loads and caches isolated model catalogs per execution `targetKey`. */
export class ModelCatalogDirectory {
  private readonly buckets = new Map<string, TargetCatalogBucket>()
  private readonly peerOrigins = new Map<string, PeerModelOrigin>()
  private readonly options: ModelCatalogDirectoryOptions

  /** Local Host catalog store (preserved for single-target callers). */
  readonly store: SnapshotStore<ModelCatalogState>

  /**
   * @param ctx - the providing plugin's context, whose `remote.models`
   * namespace carries target-routed catalog requests.
   * @param options - optional peer-origin fetcher and EnvironmentRegistry override.
   */
  constructor(private readonly ctx: ClientContext, options: ModelCatalogDirectoryOptions = {}) {
    this.options = options
    this.store = this.bucketFor(LOCAL_TARGET_KEY).store
  }

  /**
   * Register (or update) a peer-source origin bucket so `load(catalogKey)`
   * resolves models from that source machine rather than the space sandbox.
   * @param origin - peer session model origin.
   */
  registerPeerOrigin(origin: PeerModelOrigin): void {
    this.peerOrigins.set(origin.catalogKey, origin)
    this.bucketFor(origin.catalogKey)
  }

  private bucketFor(targetKey?: string): TargetCatalogBucket {
    const key = normalizeTargetKey(targetKey)
    const existing = this.buckets.get(key)
    if (existing !== undefined) return existing
    const created: TargetCatalogBucket = {
      store: createSnapshotStore<ModelCatalogState>({
        value: null,
        status: 'idle',
        error: null,
      }),
      reasoning: new Map(),
      generation: 0,
      inflight: undefined,
    }
    this.buckets.set(key, created)
    return created
  }

  /** Return the reactive catalog store strictly scoped to `targetKey`. */
  getStore(targetKey?: string): SnapshotStore<ModelCatalogState> {
    return this.bucketFor(targetKey).store
  }

  /** Read the current catalog snapshot for `targetKey` (plus `hasModel`/`defaultModelId` helpers for hydration barriers). */
  getSnapshot(targetKey?: string): ModelCatalogState & {
    readonly defaultModelId: string | null
    readonly hasModel: (modelId: string) => boolean
  } {
    const state = this.bucketFor(targetKey).store.getSnapshot()
    const defaultModelId = state.value?.default?.model ?? null
    return {
      ...state,
      defaultModelId,
      hasModel: (modelId: string) => this.hasModel(modelId, targetKey),
    }
  }

  /** Whether `modelId` (or `provider/model`) exists in the loaded catalog for `targetKey`. */
  hasModel(modelId: string, targetKey?: string): boolean {
    if (!modelId) return false
    const value = this.bucketFor(targetKey).store.getSnapshot().value
    if (value === null) return false
    return value.groups.some(group => group.models.some(
      model => model.id === modelId || `${group.id}/${model.id}` === modelId,
    ))
  }

  /**
   * Read the last advertised reasoning metadata for `targetKey`, including unavailable models.
   * @param selection - provider and model whose effort is displayed.
   * @param targetKey - owning execution target key (defaults to `'local'`).
   * @returns reasoning metadata observed for this target during the current generation.
   */
  reasoningFor(selection: ModelSelection, targetKey?: string): ModelProviderGroup['models'][number]['reasoning'] {
    return this.bucketFor(targetKey).reasoning.get(JSON.stringify([selection.provider, selection.model]))
  }

  private async fetchCatalogForTarget(key: string): Promise<ModelCatalog> {
    const peerOrigin = this.peerOrigins.get(key)
    if (peerOrigin !== undefined) {
      if (this.options.fetchPeerCatalog) return this.options.fetchPeerCatalog(peerOrigin)
      return fetchPeerSessionCatalog(peerOrigin, this.options.envRegistry)
    }
    if (key !== LOCAL_TARGET_KEY) {
      const registry: EnvRegistryLike | undefined = this.options.envRegistry ?? (globalThis as {
        readonly __DSH_ENV_REGISTRY__?: EnvRegistryLike
      }).__DSH_ENV_REGISTRY__
      const envClient = registry?.get?.(key)
      if (envClient !== null && envClient !== undefined && typeof envClient.fetchModelCatalog === 'function') {
        const raw = await envClient.fetchModelCatalog()
        if (isModelCatalogShape(raw)) return raw
        if (typeof raw === 'object' && raw !== null && 'ok' in raw) {
          const res = raw as { ok: boolean; value?: ModelCatalog; error?: { code?: string; message?: string } }
          if (res.ok && isModelCatalogShape(res.value)) return res.value
          throw new Error(`${res.error?.code ?? 'CATALOG_ERROR'}: ${res.error?.message ?? 'failed to load target model catalog'}`)
        }
        throw new Error('Invalid target catalog')
      }
      if (registry !== undefined) throw new Error('The target catalog is unavailable')
    }
    const callCatalog = this.ctx.remote.models.catalog as (
      request?: { readonly targetKey?: string },
    ) => ReturnType<ClientContext['remote']['models']['catalog']>
    const response = key === LOCAL_TARGET_KEY
      ? await callCatalog()
      : await callCatalog({ targetKey: key })
    if (!response.ok) {
      throw new Error(`${response.error.code}: ${response.error.message}`)
    }
    return response.value
  }

  /**
   * Return the current generation's catalog for `targetKey`, sharing its one in-flight load.
   * @param targetKey - owning execution target key (defaults to `'local'`).
   * @returns the loaded target-scoped catalog.
   */
  load(targetKey?: string): Promise<ModelCatalog> {
    const key = normalizeTargetKey(targetKey)
    const bucket = this.bucketFor(key)
    const state = bucket.store.getSnapshot()
    if (state.status === 'ready' && state.value !== null) return Promise.resolve(state.value)
    if (bucket.inflight !== undefined) return bucket.inflight
    const generation = bucket.generation
    bucket.store.update((draft) => {
      draft.status = 'loading'
      draft.error = null
    })
    const operation = this.fetchCatalogForTarget(key).then((catalogValue) => {
      if (generation === bucket.generation) {
        for (const group of catalogValue.groups) {
          for (const model of group.models) {
            bucket.reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning)
          }
        }
        bucket.store.set({ value: catalogValue, status: 'ready', error: null })
      }
      return catalogValue
    }).catch((error: unknown) => {
      if (generation === bucket.generation) {
        bucket.store.update((draft) => {
          draft.status = 'error'
          draft.error = error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    }).finally(() => {
      if (generation === bucket.generation && bucket.inflight === operation) bucket.inflight = undefined
    })
    bucket.inflight = operation
    return operation
  }

  /**
   * Invalidate the loaded catalog for `targetKey`; the next read reloads it.
   * @param clear - whether values from the previous generation must be hidden.
   * @param targetKey - target to invalidate (defaults to `'local'`).
   */
  private invalidateBucket(key: string, clear = false): void {
    const bucket = this.bucketFor(key)
    bucket.generation += 1
    bucket.inflight = undefined
    const value = clear ? null : bucket.store.getSnapshot().value
    bucket.store.set({ value, status: 'idle', error: null })
  }

  /** Invalidate and reload one target's catalog (or all tracked targets when omitted). */
  refresh(targetKey?: string): void {
    const keys = targetKey !== undefined ? [normalizeTargetKey(targetKey)] : [...this.buckets.keys()]
    for (const key of keys) {
      this.invalidateBucket(key, false)
      void this.load(key).catch(() => { /* the selector exposes the shared error */ })
    }
  }

  /**
   * Forget a disconnected target without waking its replacement runtime.
   * @param targetKey - Target whose connection ended.
   */
  disconnect(targetKey: string): void {
    const key = normalizeTargetKey(targetKey)
    for (const scopeKey of [...this.peerOrigins.keys()]) {
      if (isCatalogKeyForTarget(scopeKey, key) && this.buckets.has(scopeKey)) this.disconnectBucket(scopeKey)
    }
    if (!this.buckets.has(key)) return
    this.disconnectBucket(key)
  }

  private disconnectBucket(key: string): void {
    this.bucketFor(key).reasoning.clear()
    this.invalidateBucket(key, true)
  }

  /** Clear target-specific values and reload the replacement generation (scoped or all targets). */
  resetGeneration(targetKey?: string): void {
    const keys = targetKey !== undefined ? [normalizeTargetKey(targetKey)] : [...this.buckets.keys()]
    for (const key of keys) {
      this.bucketFor(key).reasoning.clear()
      this.invalidateBucket(key, true)
      void this.load(key).catch(() => { /* the selector exposes the shared error */ })
    }
  }
}
