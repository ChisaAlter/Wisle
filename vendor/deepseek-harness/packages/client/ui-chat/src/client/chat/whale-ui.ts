import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'
import type { WhalePanelOperation } from './whale-ui-store.ts'

/** Host acknowledgement of one completed Whale UI action. */
export type WhaleActionResult = { ok: true } | { ok: false; error: string }

/** Source language compiled by the single Whale UI viewer. */
export type WhaleSourceLanguage = 'whale-ui'

/** Host action names advertised via Whale UI capability negotiation. */
export type WhaleActionName = 'assistant' | 'open-url' | 'clipboard' | 'download' | 'open-file'

/** Host capability summary negotiated with the isolated Whale UI viewer. */
export interface WhaleCapabilities {
  readonly actions?: readonly WhaleActionName[]
  readonly resources?: readonly string[]
  readonly offline?: boolean
}

/** Persisted or streaming render_ui metadata passed by the owning Tool card. */
export interface WhaleUiToolOwner {
  readonly callId: string
  readonly seq?: number | undefined
  readonly metadata: unknown
  readonly streaming?: boolean | undefined
}

/** Payload shared when pinning a Whale UI frame into the workbench. */
export interface WhaleUiPanelTarget {
  readonly instanceId: string
  readonly title: string
  readonly code: string
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** One settled render_ui result, declared by its Tool card and rendered by Whale UI. */
    'tool.call.whale-ui': { kind: 'single'; scope: 'session'; owner: WhaleUiToolOwner }
  }
}

/** Explicit user action emitted by the isolated Whale UI renderer. */
export interface WhaleUiAssistantAction {
  readonly message: string
  readonly formState?: unknown
  readonly context?: unknown
}

/** Assistant-only capabilities, bound to the node's owning Session by its registration. */
export interface WhaleUiInjected {
  hooks: {
    whaleUiTheme: ObservableSnapshot<ThemeSnapshot | null>
    whaleUiLocale: ObservableSnapshot<'zh' | 'en'>
  }
  sendWhaleUiAction(action: WhaleUiAssistantAction): Promise<WhaleActionResult>
  readWhaleUiState(instanceId: string): Record<string, unknown>
  saveWhaleUiState(instanceId: string, state: Record<string, unknown>): void
  pinWhaleUiToPanel?: (target: WhaleUiPanelTarget) => void
  openWhaleUiFile?: (path: string, line?: number) => Promise<WhaleActionResult>
}

/** Plain capabilities passed from the Assistant slot into its prose renderer. */
export interface AssistantWhaleUi {
  readonly identity: string
  readonly sessionId?: string | undefined
  readonly theme: ThemeSnapshot | null
  readonly locale?: 'zh' | 'en'
  /** Real Session sequence, supplied by the owning Chat node. */
  readonly seq?: number | undefined
  readonly send: WhaleUiInjected['sendWhaleUiAction']
  readonly readState: WhaleUiInjected['readWhaleUiState']
  readonly saveState: WhaleUiInjected['saveWhaleUiState']
  readonly publishPanel?: (operation: WhalePanelOperation) => void
  readonly pinToPanel?: WhaleUiInjected['pinWhaleUiToPanel']
  readonly openWhaleUiFile?: WhaleUiInjected['openWhaleUiFile']
}

/** Keep populated fields in the replayable prompt; plain buttons send only their label. */
export function whaleUiActionText(action: WhaleUiAssistantAction): string {
  const parts = [action.message]
  for (const [label, value] of [['form state', action.formState], ['context', action.context]] as const) {
    if (value === undefined || value === null || value === '') continue
    const serialized = JSON.stringify(value)
    if (serialized !== undefined && serialized !== '{}') parts.push(`Whale UI ${label}:\n${serialized}`)
  }
  return parts.join('\n\n')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const WHALE_UI_STATE_PREFIX = 'whale-ui:state:v2:'
const MAX_APPLIED_PATCH_CALL_IDS = 64

interface WhaleUiStateEnvelope {
  readonly version: 2
  readonly state: Record<string, unknown>
  readonly sessionId?: string | undefined
  readonly updatedAt?: number | undefined
  readonly appliedPatchCallIds?: readonly string[] | undefined
}

let lastPersistedTimestamp = 0

function nextPersistedTimestamp(): number {
  const now = Date.now()
  lastPersistedTimestamp = now > lastPersistedTimestamp ? now : lastPersistedTimestamp + 1
  return lastPersistedTimestamp
}

function getStorage(): Storage | null {
  return typeof localStorage === 'undefined' ? null : localStorage
}

function readWhaleUiStateEnvelope(instanceId: string): WhaleUiStateEnvelope | null {
  const storage = getStorage()
  if (storage === null) return null
  const stored = storage.getItem(`${WHALE_UI_STATE_PREFIX}${instanceId}`)
  if (stored === null) return null
  const envelope: unknown = JSON.parse(stored)
  if (!record(envelope) || envelope.version !== 2 || !record(envelope.state)) {
    throw new Error('Saved Whale UI state has an unsupported format.')
  }
  const sessionId = typeof envelope.sessionId === 'string' && envelope.sessionId.length > 0
    ? envelope.sessionId
    : undefined
  const updatedAt = typeof envelope.updatedAt === 'number' && Number.isFinite(envelope.updatedAt)
    ? envelope.updatedAt
    : undefined
  const appliedPatchCallIds = Array.isArray(envelope.appliedPatchCallIds)
    ? envelope.appliedPatchCallIds
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .slice(-MAX_APPLIED_PATCH_CALL_IDS)
    : undefined
  return {
    version: 2,
    state: envelope.state,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(appliedPatchCallIds === undefined || appliedPatchCallIds.length === 0 ? {} : { appliedPatchCallIds }),
  }
}

function writeWhaleUiStateEnvelope(instanceId: string, envelope: WhaleUiStateEnvelope): void {
  const storage = getStorage()
  if (storage === null) return
  const payload: Record<string, unknown> = { version: 2, state: envelope.state }
  if (envelope.sessionId !== undefined && envelope.sessionId.length > 0) payload.sessionId = envelope.sessionId
  if (envelope.updatedAt !== undefined && Number.isFinite(envelope.updatedAt)) payload.updatedAt = envelope.updatedAt
  if (envelope.appliedPatchCallIds !== undefined && envelope.appliedPatchCallIds.length > 0) {
    payload.appliedPatchCallIds = envelope.appliedPatchCallIds.slice(-MAX_APPLIED_PATCH_CALL_IDS)
  }
  storage.setItem(`${WHALE_UI_STATE_PREFIX}${instanceId}`, JSON.stringify(payload))
}

function appendAppliedPatchCallId(existing: readonly string[] | undefined, callId: string): readonly string[] {
  if (existing !== undefined && existing.includes(callId)) return existing
  const next = existing === undefined ? [callId] : [...existing, callId]
  return next.length > MAX_APPLIED_PATCH_CALL_IDS ? next.slice(-MAX_APPLIED_PATCH_CALL_IDS) : next
}

interface PersistedSurfaceRecord {
  readonly instanceId: string
  readonly envelope: WhaleUiStateEnvelope
}

function listPersistedSessionSurfaces(sessionId: string): PersistedSurfaceRecord[] {
  const storage = getStorage()
  if (storage === null) return []
  const matches: PersistedSurfaceRecord[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key === null || !key.startsWith(WHALE_UI_STATE_PREFIX)) continue
    const instanceId = key.slice(WHALE_UI_STATE_PREFIX.length)
    try {
      const envelope = readWhaleUiStateEnvelope(instanceId)
      if (envelope !== null && envelope.sessionId === sessionId) {
        matches.push({ instanceId, envelope })
      }
    } catch { /* ignore unreadable entries during scan */ }
  }
  return matches
}

function findPersistedAppliedPatchTarget(sessionId: string, callId: string): string | null {
  for (const entry of listPersistedSessionSurfaces(sessionId)) {
    if (entry.envelope.appliedPatchCallIds?.includes(callId)) return entry.instanceId
  }
  return null
}

function findLatestPersistedSurface(sessionId: string): PersistedSurfaceRecord | null {
  let latest: PersistedSurfaceRecord | null = null
  let latestTime = -1
  for (const entry of listPersistedSessionSurfaces(sessionId)) {
    const time = entry.envelope.updatedAt ?? 0
    if (latest === null || time >= latestTime) {
      latest = entry
      latestTime = time
    }
  }
  return latest
}

function resolvePersistedPatchTarget(sessionId: string, targetId: string): PersistedSurfaceRecord | null {
  if (targetId === 'latest') return findLatestPersistedSurface(sessionId)
  try {
    const envelope = readWhaleUiStateEnvelope(targetId)
    return envelope !== null && envelope.sessionId === sessionId ? { instanceId: targetId, envelope } : null
  } catch {
    return null
  }
}

/**
 * Read v2 browser-local state.
 * @param instanceId - stable Session, Assistant, block and source-offset identity.
 * @returns the viewer's opaque interaction record, preserving its own state version.
 */
export function readWhaleUiState(instanceId: string): Record<string, unknown> {
  return readWhaleUiStateEnvelope(instanceId)?.state ?? {}
}

/** Persist explicit viewer state synchronously; never persist HTML or application capabilities. */
export function saveWhaleUiState(instanceId: string, state: Record<string, unknown>): void {
  let existing: WhaleUiStateEnvelope | null = null
  try { existing = readWhaleUiStateEnvelope(instanceId) } catch { /* replace corrupt entry on explicit save */ }
  writeWhaleUiStateEnvelope(instanceId, {
    version: 2,
    state,
    ...(existing?.sessionId === undefined ? {} : { sessionId: existing.sessionId }),
    updatedAt: nextPersistedTimestamp(),
    ...(existing?.appliedPatchCallIds === undefined ? {} : { appliedPatchCallIds: existing.appliedPatchCallIds }),
  })
}

/** Record or refresh the owning Session metadata for one instance without altering viewer state. */
export function recordWhaleUiStateOwner(instanceId: string, sessionId: string, refreshTimestamp = true): void {
  if (sessionId.length === 0) return
  const existing = readWhaleUiStateEnvelope(instanceId)
  if (!refreshTimestamp && existing !== null && existing.sessionId === sessionId) return
  writeWhaleUiStateEnvelope(instanceId, {
    version: 2,
    state: existing?.state ?? {},
    sessionId,
    updatedAt: nextPersistedTimestamp(),
    ...(existing?.appliedPatchCallIds === undefined ? {} : { appliedPatchCallIds: existing.appliedPatchCallIds }),
  })
}

/** Outcome of routing one in-place `state-patch` tool result. */
export interface WhaleUiStatePatchResult {
  readonly applied: boolean
  readonly deduplicated: boolean
  readonly targetId: string | null
  readonly patchedKeys: readonly string[]
}

/** Extract the owning Session id encoded as the first colon-delimited segment of an instanceId. */
export function sessionIdFromInstanceId(instanceId: string): string {
  const colon = instanceId.indexOf(':')
  if (colon <= 0) return instanceId
  try { return decodeURIComponent(instanceId.slice(0, colon)) }
  catch { return instanceId.slice(0, colon) }
}

/** Merge a `$var` state patch into a persisted or live Whale UI state record using canonical v1 envelope shape. */
export function mergeWhaleUiStatePatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const existingValues = current.format === 'whale-ui-state' && record(current.values)
    ? current.values
    : current
  return {
    format: 'whale-ui-state',
    version: 1,
    values: { ...existingValues, ...patch },
  }
}

function extractWhaleUiDirtyValues(state: Record<string, unknown>): Record<string, unknown> {
  const raw = state.format === 'whale-ui-state' && record(state.values) ? state.values : state
  const values: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) values[key] = value
  }
  return values
}

interface WhaleUiSurfaceRecord {
  readonly instanceId: string
  readonly sessionId: string
  title: string
  state: Record<string, unknown>
  readonly handles: Map<symbol, (patch: Record<string, unknown>) => void>
}

interface SessionSurfaceState {
  readonly surfaces: Map<string, WhaleUiSurfaceRecord>
  latestInstanceId: string | null
}

class WhaleUiSurfaceRegistry {
  private readonly sessions = new Map<string, SessionSurfaceState>()
  private readonly appliedPatchCalls = new Map<string, WhaleUiStatePatchResult>()

  register(
    sessionId: string,
    entry: {
      readonly instanceId: string
      readonly title?: string
      readonly state?: Record<string, unknown>
      readonly applyStatePatch: (patch: Record<string, unknown>) => void
    },
  ): () => void {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = { surfaces: new Map(), latestInstanceId: null }
      this.sessions.set(sessionId, session)
    }
    const token = Symbol(entry.instanceId)
    let surface = session.surfaces.get(entry.instanceId)
    if (surface === undefined) {
      surface = {
        instanceId: entry.instanceId,
        sessionId,
        title: entry.title ?? '',
        state: entry.state ?? {},
        handles: new Map(),
      }
    } else {
      if (entry.title !== undefined && entry.title !== '') surface.title = entry.title
      if (entry.state !== undefined) surface.state = entry.state
      session.surfaces.delete(entry.instanceId)
    }
    surface.handles.set(token, entry.applyStatePatch)
    session.surfaces.set(entry.instanceId, surface)
    session.latestInstanceId = entry.instanceId
    return () => {
      const currentSession = this.sessions.get(sessionId)
      const currentSurface = currentSession?.surfaces.get(entry.instanceId)
      if (currentSession === undefined || currentSurface === undefined) return
      currentSurface.handles.delete(token)
      if (currentSurface.handles.size > 0) return
      currentSession.surfaces.delete(entry.instanceId)
      if (currentSession.latestInstanceId === entry.instanceId) {
        const remaining = [...currentSession.surfaces.keys()]
        currentSession.latestInstanceId = remaining.at(-1) ?? null
      }
      if (currentSession.surfaces.size === 0) this.sessions.delete(sessionId)
    }
  }

  updateTitle(sessionId: string, instanceId: string, title: string): void {
    const surface = this.sessions.get(sessionId)?.surfaces.get(instanceId)
    if (surface !== undefined) surface.title = title
  }

  updateState(sessionId: string, instanceId: string, state: Record<string, unknown>): void {
    const session = this.sessions.get(sessionId)
    const surface = session?.surfaces.get(instanceId)
    if (session === undefined || surface === undefined) return
    surface.state = state
    session.surfaces.delete(instanceId)
    session.surfaces.set(instanceId, surface)
    session.latestInstanceId = instanceId
  }

  touch(sessionId: string, instanceId: string): void {
    const session = this.sessions.get(sessionId)
    const surface = session?.surfaces.get(instanceId)
    if (session === undefined || surface === undefined) return
    session.surfaces.delete(instanceId)
    session.surfaces.set(instanceId, surface)
    session.latestInstanceId = instanceId
    try {
      const existing = readWhaleUiStateEnvelope(instanceId)
      if (existing !== null && existing.sessionId === sessionId) {
        writeWhaleUiStateEnvelope(instanceId, { ...existing, updatedAt: nextPersistedTimestamp() })
      }
    } catch { /* ignore storage errors on focus touch */ }
  }

  getActive(sessionId: string): { readonly instanceId: string; readonly title: string; readonly state: Record<string, unknown> } | undefined {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return undefined
    const latest = session.latestInstanceId === null ? undefined : session.surfaces.get(session.latestInstanceId)
    if (latest !== undefined && Object.keys(extractWhaleUiDirtyValues(latest.state)).length > 0) {
      return { instanceId: latest.instanceId, title: latest.title, state: latest.state }
    }
    const candidates = [...session.surfaces.values()].reverse()
    for (const candidate of candidates) {
      if (Object.keys(extractWhaleUiDirtyValues(candidate.state)).length > 0) {
        return { instanceId: candidate.instanceId, title: candidate.title, state: candidate.state }
      }
    }
    return undefined
  }

  applyStatePatch(
    sessionId: string,
    targetId: string,
    patch: Record<string, unknown>,
    callId?: string,
  ): WhaleUiStatePatchResult {
    const patchedKeys = Object.keys(patch)
    const callKey = callId === undefined ? null : `${sessionId}:${callId}`
    if (callKey !== null && callId !== undefined) {
      const existingCall = this.appliedPatchCalls.get(callKey)
      if (existingCall !== undefined) return { ...existingCall, deduplicated: true }
      const persistedTargetId = findPersistedAppliedPatchTarget(sessionId, callId)
      if (persistedTargetId !== null) {
        const deduped: WhaleUiStatePatchResult = {
          applied: true,
          deduplicated: true,
          targetId: persistedTargetId,
          patchedKeys,
        }
        this.appliedPatchCalls.set(callKey, deduped)
        return deduped
      }
    }

    const session = this.sessions.get(sessionId)
    const liveId = targetId === 'latest' ? (session?.latestInstanceId ?? null) : targetId
    const surface = liveId === null ? undefined : session?.surfaces.get(liveId)
    if (surface !== undefined && liveId !== null) {
      for (const applyPatch of surface.handles.values()) applyPatch(patch)
      surface.state = mergeWhaleUiStatePatch(surface.state, patch)
      if (session !== undefined) {
        session.surfaces.delete(liveId)
        session.surfaces.set(liveId, surface)
        session.latestInstanceId = liveId
      }
      if (callId !== undefined) {
        try {
          const existing = readWhaleUiStateEnvelope(liveId)
          writeWhaleUiStateEnvelope(liveId, {
            version: 2,
            state: existing?.state ?? surface.state,
            sessionId: existing?.sessionId ?? sessionId,
            updatedAt: nextPersistedTimestamp(),
            appliedPatchCallIds: appendAppliedPatchCallId(existing?.appliedPatchCallIds, callId),
          })
        } catch { /* ignore storage errors when persisting patch dedup metadata */ }
      }
      const result: WhaleUiStatePatchResult = { applied: true, deduplicated: false, targetId: liveId, patchedKeys }
      if (callKey !== null) this.appliedPatchCalls.set(callKey, result)
      return result
    }

    const persisted = resolvePersistedPatchTarget(sessionId, targetId)
    if (persisted === null) {
      return { applied: false, deduplicated: false, targetId: targetId === 'latest' ? null : targetId, patchedKeys: [] }
    }
    try {
      const nextState = mergeWhaleUiStatePatch(persisted.envelope.state, patch)
      const appliedPatchCallIds = callId === undefined
        ? persisted.envelope.appliedPatchCallIds
        : appendAppliedPatchCallId(persisted.envelope.appliedPatchCallIds, callId)
      writeWhaleUiStateEnvelope(persisted.instanceId, {
        version: 2,
        state: nextState,
        sessionId,
        updatedAt: nextPersistedTimestamp(),
        ...(appliedPatchCallIds === undefined ? {} : { appliedPatchCallIds }),
      })
      const result: WhaleUiStatePatchResult = {
        applied: true,
        deduplicated: false,
        targetId: persisted.instanceId,
        patchedKeys,
      }
      if (callKey !== null) this.appliedPatchCalls.set(callKey, result)
      return result
    } catch {
      return { applied: false, deduplicated: false, targetId: persisted.instanceId, patchedKeys: [] }
    }
  }

  applyStatePatchCall(
    sessionId: string,
    callId: string,
    targetId: string,
    patch: Record<string, unknown>,
  ): WhaleUiStatePatchResult {
    return this.applyStatePatch(sessionId, targetId, patch, callId)
  }

  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.sessions.clear()
      this.appliedPatchCalls.clear()
      return
    }
    this.sessions.delete(sessionId)
    const prefix = `${sessionId}:`
    for (const key of this.appliedPatchCalls.keys()) {
      if (key.startsWith(prefix)) this.appliedPatchCalls.delete(key)
    }
  }
}

/** Session-scoped registry of live Whale UI surfaces for silent prompt context and `statePatch` routing. */
export const whaleUiSurfaceRegistry = new WhaleUiSurfaceRegistry()

const utf8Encoder = new TextEncoder()

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/[\r\n]+/gu, ' ')
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

function safeJsonPayload(value: Record<string, unknown>): string {
  return JSON.stringify(value).replace(/</gu, '\\u003c')
}

/**
 * Format the active dirty Whale UI surface state for one Session into a bounded
 * `<whale-ui-state>` context block (`<= maxBytes` UTF-8 bytes, valid JSON).
 */
export function formatActiveWhaleUiState(sessionId: string, maxBytes = 2048): string | null {
  const active = whaleUiSurfaceRegistry.getActive(sessionId)
  if (active === undefined) return null
  const values = extractWhaleUiDirtyValues(active.state)
  if (Object.keys(values).length === 0) return null
  const header = `<whale-ui-state origin="whale-ui" surface="${escapeXmlAttribute(active.instanceId)}" title="${escapeXmlAttribute(active.title)}">`
  const footer = '</whale-ui-state>'
  const full = `${header}\n${safeJsonPayload(values)}\n${footer}`
  if (utf8ByteLength(full) <= maxBytes) return full

  const truncated: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (key === '__truncated') continue
    const candidate = `${header}\n${safeJsonPayload({ ...truncated, [key]: value, __truncated: true })}\n${footer}`
    if (utf8ByteLength(candidate) <= maxBytes) truncated[key] = value
    else break
  }
  const bounded = `${header}\n${safeJsonPayload({ ...truncated, __truncated: true })}\n${footer}`
  if (utf8ByteLength(bounded) <= maxBytes) return bounded

  const minimalHeader = `<whale-ui-state origin="whale-ui" surface="${escapeXmlAttribute(active.instanceId.slice(0, 64))}" title="">`
  return `${minimalHeader}\n${safeJsonPayload({ __truncated: true })}\n${footer}`
}
