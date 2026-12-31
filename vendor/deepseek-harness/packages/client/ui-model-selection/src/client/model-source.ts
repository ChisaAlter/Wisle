/**
 * Unified model-origin resolution, peer-origin catalog/select transport, relay
 * source bridging (Seam C), cloud-vault recognition (Seam B), and structured
 * error semantics that never surface raw INTERNAL_ERROR codes or stacks.
 */
import type { ModelSelection, SessionSelectModelValue } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Session's peer source or relay source device is currently offline. */
    'model/source-offline': Record<string, never>
    /** Model is not available in the executing environment's catalog. */
    'model/model-unavailable': Record<string, never>
    /** Session writer is held in another window. */
    'model/session-in-use': Record<string, never>
    /** Model source device did not respond in time. */
    'model/source-timeout': Record<string, never>
    /** Cross-device relay execution route is unavailable. */
    'model/relay-unavailable': Record<string, never>
    /** Model catalog could not be loaded from the session's origin. */
    'model/catalog-unavailable': Record<string, never>
    /** Model selection failed for an unclassified reason. */
    'model/selection-failed': Record<string, never>
  }
}

type ModelSemanticCode =
  | 'model/source-offline'
  | 'model/model-unavailable'
  | 'model/session-in-use'
  | 'model/source-timeout'
  | 'model/relay-unavailable'
  | 'model/catalog-unavailable'
  | 'model/selection-failed'

/** Live-share native session id prefix (`peer~<machineId>~<localSessionId>`). */
export const PEER_SESSION_PREFIX = 'peer~'
/** Provider id prefix used by Seam B's locally injected cloud vault network models. */
export const VAULT_PROVIDER_PREFIX = 'wisle-vault-'
/** Native provider id prefix of Seam C's internal local relay routes (hidden from selector groups). */
export const INTERNAL_RELAY_PROVIDER_PREFIX = 'wisle-relay-'
/** Prefix of virtual selector group ids presenting relay source entries. */
export const RELAY_GROUP_PREFIX = 'wisle-model-relay:'
/** NUL-delimited separator between an execution targetKey and its peer source scope. */
const PEER_SCOPE_SEPARATOR = '\u0000peer:'
const KEY_SEPARATOR = '\u0000'

/** How one model row is executed once chosen. */
export type ModelSourceKind = 'local' | 'cloud-vault' | 'relay' | 'peer-source'

/** Origin and cache scope of a session's executable model catalog. */
export type SessionModelOrigin =
  | { readonly kind: 'target'; readonly targetKey: string; readonly catalogKey: string }
  | {
    readonly kind: 'peer'
    readonly targetKey: string
    readonly catalogKey: string
    readonly machineId: string
    readonly sessionAddress: string
  }

/** Minimal session summary fields read when deriving a session's model origin. */
export interface SessionOriginSummaryLike {
  readonly target?: { readonly nativeSessionId?: unknown } | null
  readonly nativeSessionId?: unknown
}

/** One relay model entry published by the main-process relay service (Seam C). */
export interface RelayModelEntry {
  readonly execution: 'relay'
  readonly relayKey: string
  readonly sourceDeviceId: string
  readonly providerKind?: string
  readonly modelId: string
  readonly label: string
  readonly capabilities?: unknown
  readonly online?: boolean
  readonly deviceName?: string
  readonly sourceDeviceName?: string
  readonly hostName?: string
}

/** Source and availability metadata for one selectable row in the directory. */
export interface ModelSourceInfo {
  readonly kind: ModelSourceKind
  readonly available: boolean
  readonly relayKey?: string
  readonly sourceDeviceId?: string
  readonly entry?: RelayModelEntry
}

/** Source-aware failure categories mapped to localized product copy by the UI. */
export type ModelErrorKind =
  | 'source-offline'
  | 'model-unavailable'
  | 'session-in-use'
  | 'timeout'
  | 'relay-unavailable'
  | 'catalog-unavailable'
  | 'generic'

/** Localized message keys owned by the `model` namespace for failures. */
export type ModelErrorMessageKey =
  | 'error.sourceOffline'
  | 'error.modelUnavailable'
  | 'error.modelUnavailablePeer'
  | 'error.sessionInUse'
  | 'error.sourceTimeout'
  | 'error.relayUnavailable'
  | 'error.catalogLoad'
  | 'error.catalogPeerLoad'
  | 'error.action'

/** Relay bridge consumed by Seam D; backed by preload IPC or an injected test adapter. */
export interface RelayBridge {
  list(): Promise<readonly RelayModelEntry[]>
  resolveHarnessRoute(entry: RelayModelEntry): Promise<{ readonly provider: string; readonly model: string }>
}

/** Relay catalog projection merged into local (non-peer) session directories. */
export interface RelayCatalogSlice {
  readonly groups: readonly ModelProviderGroup[]
  readonly sources: Readonly<Record<string, ModelSourceInfo>>
  readonly entries: ReadonlyMap<string, RelayModelEntry>
}

/** Minimal EnvironmentRegistry face used for peer-origin RPCs. */
export interface EnvRegistryLike {
  get?: (targetKey: string) => {
    rpc?: {
      call?: (channel: string, endpoint: string, payload?: unknown, signal?: AbortSignal) => Promise<unknown>
    }
    fetchModelCatalog?: () => Promise<unknown>
  } | null | undefined
  nativeSessionId?: (key: string) => string | null
}

/** Selection failure carrying a clean semantic code and message (never INTERNAL_ERROR). */
export type ModelSelectionFailure = Extract<RemoteResult<never>, { readonly ok: false }>

/**
 * Build the composite key of a provider/model pair inside source metadata.
 * @param provider - provider or virtual group id.
 * @param modelId - model id.
 * @returns stable metadata key.
 */
export function modelSourceKey(provider: string, modelId: string): string {
  return `${provider}${KEY_SEPARATOR}${modelId}`
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
}

function cleanString(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : ''
}

/**
 * Parse a strict `peer~<machineId>~<localRawId>` native session address.
 * @param value - candidate string.
 * @returns parsed machine and local raw id, or null when not a peer address.
 */
export function parsePeerSessionAddress(value: unknown): { machineId: string; localRawId: string } | null {
  if (typeof value !== 'string' || !value.startsWith(PEER_SESSION_PREFIX)) return null
  const second = value.indexOf('~', PEER_SESSION_PREFIX.length)
  if (second <= PEER_SESSION_PREFIX.length) return null
  const machineId = value.slice(PEER_SESSION_PREFIX.length, second)
  const localRawId = value.slice(second + 1)
  if (!machineId || /[\0\r\n]/.test(machineId) || !localRawId.trim() || /[\0\r\n]/.test(localRawId)) return null
  return { machineId, localRawId }
}

/**
 * Resolve a session's executable model origin and isolated catalog cache key.
 * Peer sessions scope their cache by owning account-space `targetKey` plus
 * source machine so two peer machines never share a catalog bucket.
 * @param input - session id, execution targetKey, summary and registry native id.
 * @returns resolved model origin.
 */
export function resolveSessionModelOrigin(input: {
  sessionId: string
  targetKey: string
  summary?: SessionOriginSummaryLike | null
  registryNativeSessionId?: string | null
}): SessionModelOrigin {
  const targetKey = input.targetKey.trim() || 'local'
  const candidates = [
    input.summary?.target?.nativeSessionId,
    input.registryNativeSessionId,
    input.sessionId,
    input.summary?.nativeSessionId,
  ]
  for (const candidate of candidates) {
    const parsed = parsePeerSessionAddress(candidate)
    if (parsed) {
      return {
        kind: 'peer',
        targetKey,
        catalogKey: `${targetKey}${PEER_SCOPE_SEPARATOR}${parsed.machineId}`,
        machineId: parsed.machineId,
        sessionAddress: String(candidate).trim(),
      }
    }
  }
  return { kind: 'target', targetKey, catalogKey: targetKey }
}

/**
 * Whether a catalog scope key belongs to the given execution `targetKey`.
 * @param catalogKey - bucket key.
 * @param targetKey - execution target key.
 * @returns true for the target's own bucket and any of its peer-source buckets.
 */
export function isCatalogKeyForTarget(catalogKey: string, targetKey: string): boolean {
  return catalogKey === targetKey || catalogKey.startsWith(`${targetKey}${PEER_SCOPE_SEPARATOR}`)
}

/**
 * Whether a provider group id is Seam C's internal native relay route group.
 * @param providerId - provider group id.
 * @returns true when the group must not be shown directly in the selector.
 */
export function isInternalRelayProviderId(providerId: string): boolean {
  return providerId.startsWith(INTERNAL_RELAY_PROVIDER_PREFIX)
}

/**
 * Whether a group id is a virtual relay source group.
 * @param groupId - selector group id.
 * @returns true for virtual relay groups.
 */
export function isRelayGroupId(groupId: string): boolean {
  return groupId.startsWith(RELAY_GROUP_PREFIX)
}

/**
 * Whether a provider id is Seam B's cloud space network model group (executed locally).
 * @param providerId - provider group id.
 * @returns true for `wisle-vault-` providers.
 */
export function isVaultProviderId(providerId: string): boolean {
  return providerId.startsWith(VAULT_PROVIDER_PREFIX)
}

/** Cloud-source badge variant: space network vault model or another device's model. */
export type ModelCloudBadgeKind = 'vault' | 'peer'

/**
 * Resolve which cloud glyph a model row or composer trigger displays.
 * Cloud space network models and other-device models (relay, internal relay routes,
 * `peer~` source groups, and `peer~`-origin session catalogs) share the cloud glyph;
 * direct local providers return null so local models stay unmarked.
 * @param providerId - provider or virtual selector group id.
 * @param source - directory source metadata for this model, when present.
 * @param peerOrigin - whether the directory itself belongs to a `peer~` session.
 * @returns badge kind, or null for local-only models.
 */
export function modelCloudBadgeKind(
  providerId: string,
  source?: ModelSourceInfo,
  peerOrigin = false,
): ModelCloudBadgeKind | null {
  if (source?.kind === 'cloud-vault' || isVaultProviderId(providerId)) return 'vault'
  if (
    source?.kind === 'relay'
    || source?.entry?.execution === 'relay'
    || isInternalRelayProviderId(providerId)
    || isRelayGroupId(providerId)
  ) return 'peer'
  if (source?.kind === 'peer-source' || providerId.startsWith(PEER_SESSION_PREFIX) || peerOrigin) return 'peer'
  return null
}

function normalizeRelayEntry(value: unknown): RelayModelEntry | null {
  const row = recordOf(value)
  if (row === null) return null
  const execution = row['execution']
  if (execution !== undefined && execution !== 'relay') return null
  const modelId = cleanString(row['modelId'])
  const sourceDeviceId = cleanString(row['sourceDeviceId'])
  if (!modelId || !sourceDeviceId) return null
  const providerKind = cleanString(row['providerKind'])
  const relayKey = cleanString(row['relayKey']) || `${sourceDeviceId}:${providerKind}:${modelId}`
  const label = cleanString(row['label']) || modelId
  const capabilities = row['capabilities']
  const deviceName = cleanString(row['deviceName'])
  const sourceDeviceName = cleanString(row['sourceDeviceName'])
  const hostName = cleanString(row['hostName'])
  return {
    execution: 'relay',
    relayKey,
    sourceDeviceId,
    ...providerKind ? { providerKind } : {},
    modelId,
    label,
    ...capabilities !== undefined ? { capabilities } : {},
    ...typeof row['online'] === 'boolean' ? { online: row['online'] } : {},
    ...deviceName ? { deviceName } : {},
    ...sourceDeviceName ? { sourceDeviceName } : {},
    ...hostName ? { hostName } : {},
  }
}

function groupLabelForRelay(entries: readonly RelayModelEntry[], fallback: string): string {
  for (const entry of entries) {
    const label = cleanString(entry.deviceName) || cleanString(entry.sourceDeviceName) || cleanString(entry.hostName)
    if (label) return label
  }
  return fallback
}

/**
 * Build grouped relay rows and their source metadata, keeping offline entries
 * disabled and deduplicating model ids within each source-device group.
 * @param rawEntries - entries returned by the relay bridge.
 * @param fallbackGroupLabel - localized group label when the bridge supplies no device name.
 * @returns relay catalog slice for local session directories.
 */
export function buildRelayCatalogSlice(
  rawEntries: readonly unknown[],
  fallbackGroupLabel: string,
): RelayCatalogSlice {
  const byDevice = new Map<string, RelayModelEntry[]>()
  const seenDevicesOrder: string[] = []
  for (const raw of rawEntries) {
    const entry = normalizeRelayEntry(raw)
    if (entry === null) continue
    let list = byDevice.get(entry.sourceDeviceId)
    if (list === undefined) {
      list = []
      byDevice.set(entry.sourceDeviceId, list)
      seenDevicesOrder.push(entry.sourceDeviceId)
    }
    list.push(entry)
  }
  const groups: ModelProviderGroup[] = []
  const sources: Record<string, ModelSourceInfo> = {}
  const entries = new Map<string, RelayModelEntry>()
  for (const deviceId of seenDevicesOrder) {
    const list = byDevice.get(deviceId)
    if (list === undefined) continue
    const groupId = `${RELAY_GROUP_PREFIX}${deviceId}`
    const seenModels = new Set<string>()
    const models: { id: string; name: string }[] = []
    for (const entry of list) {
      if (seenModels.has(entry.modelId)) continue
      seenModels.add(entry.modelId)
      models.push({ id: entry.modelId, name: entry.label })
      const key = modelSourceKey(groupId, entry.modelId)
      sources[key] = {
        kind: 'relay',
        available: entry.online !== false,
        relayKey: entry.relayKey,
        sourceDeviceId: entry.sourceDeviceId,
        entry,
      }
      entries.set(key, entry)
    }
    if (models.length > 0) {
      groups.push({ id: groupId, name: groupLabelForRelay(list, fallbackGroupLabel), models })
    }
  }
  return { groups, sources, entries }
}

/**
 * Remove Seam C's internal native relay route groups from catalog display groups.
 * @param groups - host catalog groups.
 * @returns filtered groups without internal relay provider prefixes.
 */
export function withoutInternalRelayGroups(groups: readonly ModelProviderGroup[]): readonly ModelProviderGroup[] {
  return groups.filter(group => !isInternalRelayProviderId(group.id))
}

/**
 * Build source metadata for native catalog groups (cloud vault network models and
 * peer-source models). Peer-origin catalogs treat every non-vault model as served
 * by the source device unless a later relay slice overrides the entry.
 * @param groups - native catalog groups.
 * @param options - optional peer-origin flag for `peer~` session directories.
 * @returns source metadata keyed by group/model pair.
 */
export function nativeModelSources(
  groups: readonly ModelProviderGroup[],
  options?: { readonly peerOrigin?: boolean },
): Record<string, ModelSourceInfo> {
  const sources: Record<string, ModelSourceInfo> = {}
  for (const group of groups) {
    const vault = isVaultProviderId(group.id)
    const peer = !vault && (group.id.startsWith(PEER_SESSION_PREFIX) || options?.peerOrigin === true)
    if (!vault && !peer) continue
    for (const model of group.models) {
      sources[modelSourceKey(group.id, model.id)] = {
        kind: vault ? 'cloud-vault' : 'peer-source',
        available: true,
      }
    }
  }
  return sources
}

function isModelCatalogValue(value: unknown): value is ModelCatalog {
  const record = recordOf(value)
  return record !== null && Array.isArray(record['groups'])
}

/**
 * Unwrap `session/modelCatalog` responses from both direct Harness and Wisle-Cloud
 * peer routing (`{ models, permissionPresets }` envelope or direct ModelCatalog).
 * @param raw - raw RPC value or `{ ok, value, error }` envelope.
 * @returns validated ModelCatalog.
 */
export function unwrapSessionModelCatalog(raw: unknown): ModelCatalog {
  const envelope = recordOf(raw)
  if (envelope !== null && envelope['ok'] === false) {
    const error = recordOf(envelope['error'])
    const details = recordOf(error?.['details']) ?? {}
    const code = cleanString(error?.['code']) || 'MODEL_CATALOG_FAILED'
    const message = cleanString(error?.['message']) || code
    throw Object.assign(new Error(message), { code, details })
  }
  const body = envelope !== null && envelope['ok'] === true && 'value' in envelope ? envelope['value'] : raw
  const bodyRecord = recordOf(body)
  const candidate = bodyRecord !== null && isModelCatalogValue(bodyRecord['models']) ? bodyRecord['models'] : body
  if (!isModelCatalogValue(candidate)) {
    throw Object.assign(new Error('Model catalog unavailable'), { code: 'MODEL_CATALOG_FAILED', details: {} })
  }
  return candidate
}

const OFFLINE_CODES = new Set([
  'PEER/OFFLINE', 'PEER_OFFLINE', 'DEVICE_OFFLINE', 'MODEL_SOURCE_OFFLINE', 'TARGET/OFFLINE', 'SOURCE_OFFLINE',
  'MODEL/SOURCE-OFFLINE',
])
const TIMEOUT_CODES = new Set([
  'MODEL_RELAY_TIMEOUT', 'ETIMEDOUT', 'UPSTREAM_TIMEOUT', 'DEADLINE_EXCEEDED', 'MODEL/SOURCE-TIMEOUT',
])
const UNAVAILABLE_CODES = new Set(['SESSION/MODEL-UNAVAILABLE', 'MODEL_UNAVAILABLE', 'MODEL/MODEL-UNAVAILABLE'])
const RELAY_UNAVAILABLE_CODES = new Set([
  'MODEL_RELAY_UNAVAILABLE', 'RELAY_UNAVAILABLE', 'MODEL_RELAY_UNSUPPORTED', 'MODEL/RELAY-UNAVAILABLE',
])

function semanticErrorCode(kind: ModelErrorKind): ModelSemanticCode {
  switch (kind) {
    case 'source-offline': return 'model/source-offline'
    case 'model-unavailable': return 'model/model-unavailable'
    case 'session-in-use': return 'model/session-in-use'
    case 'timeout': return 'model/source-timeout'
    case 'relay-unavailable': return 'model/relay-unavailable'
    case 'catalog-unavailable': return 'model/catalog-unavailable'
    case 'generic': return 'model/selection-failed'
  }
}

/**
 * Classify any carrier, tunnel or Harness error into a clean product failure kind.
 * Handles Wisle-Cloud mapping `session/model-unavailable` to `INTERNAL_ERROR`
 * with the original code preserved in `details.rawCode`.
 * @param errorLike - thrown value or `{ code, message, details }` object.
 * @param context - operation context for fallback classification.
 * @returns failure kind and a non-INTERNAL_ERROR semantic code.
 */
export function classifyModelError(
  errorLike: unknown,
  context?: { operation?: 'load' | 'select' },
): { kind: ModelErrorKind; code: string } {
  const record = recordOf(errorLike)
  const nestedError = recordOf(record?.['error'])
  const details = recordOf(record?.['details']) ?? recordOf(nestedError?.['details'])
  const rawCode = cleanString(details?.['rawCode'])
  const code = cleanString(record?.['code']) || cleanString(nestedError?.['code'])
  const message = cleanString(errorLike instanceof Error ? errorLike.message : undefined)
    || cleanString(record?.['message']) || cleanString(nestedError?.['message']) || cleanString(typeof errorLike === 'string' ? errorLike : '')
  const codes = [code.toUpperCase(), rawCode.toUpperCase()].filter(Boolean)

  if (codes.some(item => item === 'SESSION/WRITER-HELD' || item === 'MODEL/SESSION-IN-USE')) {
    return { kind: 'session-in-use', code: semanticErrorCode('session-in-use') }
  }
  if (
    codes.some(item => OFFLINE_CODES.has(item))
    || /Target shared device is offline|Peer device is currently offline|Source device is offline|来源设备当前离线/i.test(message)
  ) {
    return { kind: 'source-offline', code: semanticErrorCode('source-offline') }
  }
  if (codes.some(item => TIMEOUT_CODES.has(item)) || /relay timed out/i.test(message)) {
    return { kind: 'timeout', code: semanticErrorCode('timeout') }
  }
  if (
    codes.some(item => UNAVAILABLE_CODES.has(item))
    || /model-unavailable|Model is unavailable on|Select an available model before sending/i.test(message)
  ) {
    return { kind: 'model-unavailable', code: semanticErrorCode('model-unavailable') }
  }
  if (codes.some(item => RELAY_UNAVAILABLE_CODES.has(item))) {
    return { kind: 'relay-unavailable', code: semanticErrorCode('relay-unavailable') }
  }
  return {
    kind: context?.operation === 'load' ? 'catalog-unavailable' : 'generic',
    code: semanticErrorCode(context?.operation === 'load' ? 'catalog-unavailable' : 'generic'),
  }
}

/**
 * Resolve the localized dictionary key for a failure kind.
 * @param kind - failure kind.
 * @param options - peer session and operation context.
 * @returns `model` namespace dictionary key.
 */
export function modelErrorMessageKey(
  kind: ModelErrorKind,
  options?: { isPeer?: boolean; operation?: 'load' | 'select' },
): ModelErrorMessageKey {
  switch (kind) {
    case 'source-offline': return 'error.sourceOffline'
    case 'timeout': return 'error.sourceTimeout'
    case 'session-in-use': return 'error.sessionInUse'
    case 'model-unavailable': return options?.isPeer ? 'error.modelUnavailablePeer' : 'error.modelUnavailable'
    case 'relay-unavailable': return 'error.relayUnavailable'
    case 'catalog-unavailable': return options?.isPeer ? 'error.catalogPeerLoad' : 'error.catalogLoad'
    case 'generic': return options?.operation === 'load'
      ? (options.isPeer ? 'error.catalogPeerLoad' : 'error.catalogLoad')
      : 'error.action'
  }
}

/**
 * Build a structured RemoteResult-style failure with a clean semantic code.
 * Callers never display `message` raw; UI text comes from `modelErrorMessageKey` + `t`.
 * @param kind - classified failure kind.
 * @returns selection failure result.
 */
export function modelFailureResult(kind: ModelErrorKind): ModelSelectionFailure {
  const code = semanticErrorCode(kind)
  return { ok: false, error: new RemoteError(code, code, {}) }
}

function extractEnvRegistry(explicit?: EnvRegistryLike | null): EnvRegistryLike | undefined {
  if (explicit) return explicit
  return (globalThis as { readonly __DSH_ENV_REGISTRY__?: EnvRegistryLike }).__DSH_ENV_REGISTRY__
}

/**
 * Read a peer session's catalog through authenticated `session/modelCatalog`
 * carrying the native `peer~` session address on its owning space target.
 * @param origin - peer session model origin.
 * @param registry - optional explicit EnvironmentRegistry (defaults to global).
 * @param signal - optional abort signal.
 * @returns source machine ModelCatalog.
 */
export async function fetchPeerSessionCatalog(
  origin: Extract<SessionModelOrigin, { kind: 'peer' }>,
  registry?: EnvRegistryLike,
  signal?: AbortSignal,
): Promise<ModelCatalog> {
  const envClient = extractEnvRegistry(registry)?.get?.(origin.targetKey)
  const call = envClient?.rpc?.call
  if (typeof call !== 'function') {
    throw Object.assign(new Error('Target environment is unavailable'), { code: 'target/offline', details: {} })
  }
  const raw = await call(
    '/api',
    'session/modelCatalog',
    { args: { sessionId: origin.sessionAddress, request: { sessionId: origin.sessionAddress } } },
    signal,
  )
  return unwrapSessionModelCatalog(raw)
}

/**
 * Execute `session/selectModel` on a peer session's source machine through the
 * owning space target's authenticated RPC channel, returning clean failures.
 * @param origin - peer session model origin.
 * @param selection - provider, model and optional effort to apply on source.
 * @param registry - optional explicit EnvironmentRegistry (defaults to global).
 * @returns RemoteResult-style selection outcome with clean failure codes.
 */
export async function selectPeerSessionModel(
  origin: Extract<SessionModelOrigin, { kind: 'peer' }>,
  selection: ModelSelection,
  registry?: EnvRegistryLike,
): Promise<RemoteResult<SessionSelectModelValue>> {
  const envClient = extractEnvRegistry(registry)?.get?.(origin.targetKey)
  const call = envClient?.rpc?.call
  if (typeof call !== 'function') {
    return modelFailureResult('source-offline')
  }
  try {
    const raw = await call('/api', 'session/selectModel', {
      args: {
        sessionId: origin.sessionAddress,
        request: {
          sessionId: origin.sessionAddress,
          provider: selection.provider,
          model: selection.model,
          ...selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {},
        },
      },
    })
    const envelope = recordOf(raw)
    if (envelope !== null && envelope['ok'] === false) {
      const classified = classifyModelError(envelope['error'], { operation: 'select' })
      return modelFailureResult(classified.kind)
    }
    const value = envelope !== null && 'value' in envelope ? envelope['value'] : raw
    return { ok: true, value: value as SessionSelectModelValue }
  } catch (error) {
    const classified = classifyModelError(error, { operation: 'select' })
    return modelFailureResult(classified.kind)
  }
}

function unwrapRelayListReply(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const envelope = recordOf(raw)
  if (envelope === null || envelope['ok'] === false) return []
  if (Array.isArray(envelope['value'])) return envelope['value']
  const value = recordOf(envelope['value'])
  if (value !== null && Array.isArray(value['items'])) return value['items']
  if (Array.isArray(envelope['items'])) return envelope['items']
  return []
}

/**
 * Adapt the main-process relay service to a typed `RelayBridge` without importing
 * any unmerged Seam C module. Reads an injected test bridge first, then preload
 * `window.shell.cloudV2` IPC methods. Returns null when relay support is absent.
 * @param hostWindow - optional host window object (defaults to globalThis).
 * @returns relay bridge or null when unavailable.
 */
export function createDefaultRelayBridge(hostWindow?: unknown): RelayBridge | null {
  const root = hostWindow ?? globalThis
  const injected = (root as { readonly __WISLE_MODEL_RELAY_BRIDGE__?: unknown }).__WISLE_MODEL_RELAY_BRIDGE__
  const shell = recordOf(recordOf(root)?.['window'])?.['shell'] ?? recordOf(root)?.['shell']
  const cloudV2 = recordOf(recordOf(shell)?.['cloudV2'])
  const bridge = injected !== undefined ? recordOf(injected) : cloudV2
  if (bridge === null) return null

  const listFn = bridge['modelRelayList'] ?? bridge['list']
  const resolveFn = bridge['modelRelayResolveRoute'] ?? bridge['resolveHarnessRoute']
  if (typeof listFn !== 'function') return null

  return {
    async list() {
      try {
        const raw = await (listFn as (this: unknown) => Promise<unknown>).call(bridge)
        return unwrapRelayListReply(raw)
          .map(normalizeRelayEntry)
          .filter((entry): entry is RelayModelEntry => entry !== null)
      } catch {
        return []
      }
    },
    async resolveHarnessRoute(entry: RelayModelEntry) {
      if (typeof resolveFn !== 'function') {
        throw Object.assign(new Error('Relay route unavailable'), { code: 'MODEL_RELAY_UNAVAILABLE' })
      }
      const raw = await (resolveFn as (this: unknown, entry: RelayModelEntry) => Promise<unknown>).call(bridge, entry)
      const envelope = recordOf(raw)
      if (envelope !== null && envelope['ok'] === false) {
        throw Object.assign(new Error(cleanString(envelope['message']) || 'Relay unavailable'), {
          code: cleanString(envelope['code']) || 'MODEL_RELAY_UNAVAILABLE',
        })
      }
      const route = recordOf(envelope !== null && 'value' in envelope ? envelope['value'] : raw)
      const provider = cleanString(route?.['provider'])
      const model = cleanString(route?.['model'])
      if (!provider || !model) {
        throw Object.assign(new Error('Relay route unavailable'), { code: 'MODEL_RELAY_UNAVAILABLE' })
      }
      return { provider, model }
    },
  }
}
