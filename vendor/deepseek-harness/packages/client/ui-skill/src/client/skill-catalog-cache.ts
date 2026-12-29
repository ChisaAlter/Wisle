/**
 * Scope-aware client skill-catalog cache: shares a single
 * `WorkspaceCapabilityBase` (keyed by canonical workspace, preset, execution
 * target, and permission boundary) across every Session in the same scope,
 * while isolating per-session preset transitions into a `SessionCapabilityDelta`
 * bucket and failing closed when workspace metadata or owner authority is absent.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SkillEntry } from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Version stamp matching the CapabilityCatalog contract for skill bases. */
export interface SkillCapabilityStamp {
  readonly workspaceRevision: string
  readonly presetRevision: string
  readonly toolRevision: string
  readonly permissionRevision: string
  readonly sessionRevision?: string
}

/** Resolved capability scope for one Session's skill catalog. */
export interface SkillScopeDescriptor {
  readonly scopeKey: string
  readonly shared: boolean
  readonly workspaceRevision: string
  readonly presetRevision: string
  readonly permissionRevision: string
}

/** One shared or session-isolated skill-catalog fetch. */
export interface SkillCatalogEntry {
  readonly scopeKey: string
  readonly shared: boolean
  readonly stamp: SkillCapabilityStamp
  readonly promise: Promise<readonly SkillEntry[]>
  readonly abort: AbortController
  settled?: readonly SkillEntry[]
  readonly sessions: Set<SessionId>
}

interface SessionSkillBinding {
  baseScopeKey: string
  overrideRevision: number
  entryKey: string
}

interface OptionalRemoteAccess {
  whenAccess?(action: string, callback: () => () => void): () => void
  source?(kind: string, id: string, action: string): { getSnapshot(): boolean }
}

/** Normalize a workspace path so equivalent spellings share one WorkspaceCapabilityBase. */
export function canonicalizeSkillWorkspacePath(raw: string): string {
  const normalized = raw.trim().replaceAll('\\', '/')
  const withoutTrailing = normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/u.test(normalized)
    ? normalized.replace(/\/+$/u, '')
    : normalized
  return /^[A-Za-z]:/u.test(withoutTrailing)
    ? `${withoutTrailing[0]!.toLowerCase()}${withoutTrailing.slice(1)}`
    : withoutTrailing
}

/** Whether the current Peer has full owner-tier authority (safe to share workspace bases). */
function hasOwnerSkillAccess(ctx: ClientContext): boolean {
  const access = ctx.get('remoteAccess' as never) as OptionalRemoteAccess | undefined
  if (access === undefined || typeof access.whenAccess !== 'function') return true
  let ownerAllowed = false
  const stop = access.whenAccess('skills/list', () => {
    ownerAllowed = true
    return () => {}
  })
  stop()
  return ownerAllowed
}

/** Whether the optional per-session access gate allows `skills/list` for `sessionId`. */
function sessionSkillAccessAllowed(ctx: ClientContext, sessionId: SessionId): boolean {
  const access = ctx.get('remoteAccess' as never) as OptionalRemoteAccess | undefined
  if (access === undefined || typeof access.source !== 'function') return true
  return access.source('session', String(sessionId), 'skills/list').getSnapshot()
}

/**
 * Resolve the real capability scope for `sessionId` from client session metadata
 * and optional access boundaries. Fails closed to a session-isolated bucket when
 * workspace identity is missing or the peer is not an owner.
 */
export function resolveSkillScope(
  ctx: ClientContext,
  sessions: ISessions,
  sessionId: SessionId,
): SkillScopeDescriptor {
  const isolatedKey = `session:${String(sessionId)}`
  if (sessions.subagentAddress(sessionId) !== undefined) {
    return {
      scopeKey: `subagent:${String(sessionId)}`,
      shared: false,
      workspaceRevision: `subagent:${String(sessionId)}`,
      presetRevision: 'subagent',
      permissionRevision: 'subagent',
    }
  }
  if (!hasOwnerSkillAccess(ctx) || !sessionSkillAccessAllowed(ctx, sessionId)) {
    return {
      scopeKey: isolatedKey,
      shared: false,
      workspaceRevision: isolatedKey,
      presetRevision: 'restricted',
      permissionRevision: 'restricted',
    }
  }
  const listState = sessions.list?.getSnapshot()
  const row = listState?.byId[sessionId]
  const projected = listState?.projectionsBySession?.[sessionId]?.values as Readonly<Record<string, unknown>> | undefined
  const rowProjected = row?.projectionValues as Readonly<Record<string, unknown>> | undefined
  const rawCwd = (typeof projected?.workingDirectory === 'string' ? projected.workingDirectory : undefined)
    ?? (typeof rowProjected?.workingDirectory === 'string' ? rowProjected.workingDirectory : undefined)
    ?? row?.cwd
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    return {
      scopeKey: isolatedKey,
      shared: false,
      workspaceRevision: isolatedKey,
      presetRevision: 'unknown',
      permissionRevision: 'owner',
    }
  }
  const canonicalCwd = canonicalizeSkillWorkspacePath(rawCwd)
  const rawPreset = projected?.agentPreset ?? row?.projectionValues?.agentPreset
  const presetRevision = typeof rawPreset === 'string' && rawPreset.length > 0 ? rawPreset : 'default'
  const backend = row?.backend ?? 'local'
  const targetKey = row?.target?.targetKey ?? ''
  const targetKind = row?.target?.kind ?? ''
  const spaceId = row?.target?.spaceId ?? row?.spaceId ?? ''
  const targetDeviceId = row?.target?.deviceId ?? row?.targetDeviceId ?? ''
  const targetMode = row?.targetMode ?? ''
  const presentationOwner = row?.presentation?.owner ?? ''
  const composerMode = row?.presentation?.composer ?? ''
  const workspaceRevision = JSON.stringify([
    canonicalCwd,
    backend,
    targetKey,
    targetKind,
    spaceId,
    targetDeviceId,
    targetMode,
    presentationOwner,
    composerMode,
  ])
  const permissionRevision = 'owner'
  return {
    scopeKey: JSON.stringify(['skills-base', workspaceRevision, presetRevision, permissionRevision]),
    shared: true,
    workspaceRevision,
    presetRevision,
    permissionRevision,
  }
}

export interface SkillCatalogCacheDeps {
  readonly resolveScope: (sessionId: SessionId) => SkillScopeDescriptor
  readonly fetchSkills: (sessionId: SessionId, signal: AbortSignal) => Promise<readonly SkillEntry[]>
  readonly onLexiconChanged: (sessionId: SessionId) => void
}

/**
 * Scope-keyed single-flight cache for client skill catalogs.
 * Multiple sessions sharing the same {@link SkillScopeDescriptor.scopeKey}
 * share one in-flight/settled {@link SkillCatalogEntry}.
 */
export class SkillCatalogCache {
  private readonly entries = new Map<string, SkillCatalogEntry>()
  private readonly bindings = new Map<SessionId, SessionSkillBinding>()
  private toolRevision = 0
  private nextOverrideRevision = 1

  constructor(private readonly deps: SkillCatalogCacheDeps) {}

  /** Synchronously read a settled catalog for `sessionId` if its scope base (or delta) is ready. */
  settledFor(sessionId: SessionId): readonly SkillEntry[] | undefined {
    const entry = this.lookupEntry(sessionId)
    return entry?.settled
  }

  /** Return the settled stamp for `sessionId`, if ready. */
  stampFor(sessionId: SessionId): SkillCapabilityStamp | undefined {
    const entry = this.lookupEntry(sessionId)
    return entry?.settled === undefined ? undefined : entry.stamp
  }

  /**
   * Attach `sessionId` to an already-warm (`settled` or in-flight)
   * WorkspaceCapabilityBase in O(1) without triggering a cold `skills/list` HTTP
   * pull on the session-switch hot path.
   * @returns `true` if an existing base entry was attached, `false` if cold.
   */
  attachIfWarm(sessionId: SessionId): boolean {
    const existing = this.lookupEntry(sessionId)
    if (existing === undefined) return false
    const { entryKey } = this.bindSession(sessionId)
    const target = this.entries.get(entryKey)
    if (target === undefined) return false
    target.sessions.add(sessionId)
    return true
  }

  /**
   * Bind `sessionId` to its current scope and return its shared or newly started fetch.
   * When another session in the same workspace/preset already warmed or started the base,
   * this reuses the existing entry with 0 additional `skills/list` RPCs.
   */
  getOrFetch(sessionId: SessionId): SkillCatalogEntry {
    const { entryKey, scope } = this.bindSession(sessionId)
    const existing = this.entries.get(entryKey)
    if (existing !== undefined) {
      existing.sessions.add(sessionId)
      return existing
    }
    const abort = new AbortController()
    const stamp: SkillCapabilityStamp = Object.freeze({
      workspaceRevision: scope.workspaceRevision,
      presetRevision: scope.presetRevision,
      toolRevision: String(this.toolRevision),
      permissionRevision: scope.permissionRevision,
      ...scope.shared ? {} : { sessionRevision: String(sessionId) },
    })
    const promise = this.deps.fetchSkills(sessionId, abort.signal)
    const entry: SkillCatalogEntry = {
      scopeKey: entryKey,
      shared: scope.shared,
      stamp,
      promise,
      abort,
      sessions: new Set([sessionId]),
    }
    this.entries.set(entryKey, entry)
    promise.then(
      (skills) => {
        if (this.entries.get(entryKey) !== entry) return
        entry.settled = skills
        for (const boundId of [...entry.sessions]) {
          this.deps.onLexiconChanged(boundId)
        }
      },
      () => {
        if (this.entries.get(entryKey) === entry) this.entries.delete(entryKey)
      },
    )
    return entry
  }

  /**
   * Invalidate one Session (e.g. `agent-preset/selected`) without evicting a settled
   * shared WorkspaceCapabilityBase still serving peers on the previous preset.
   */
  invalidateSession(sessionId: SessionId): void {
    const scope = this.deps.resolveScope(sessionId)
    const previous = this.bindings.get(sessionId)
    if (previous !== undefined) {
      const prevEntry = this.entries.get(previous.entryKey)
      if (prevEntry !== undefined) {
        prevEntry.sessions.delete(sessionId)
        // Never evict a settled shared WorkspaceCapabilityBase on a single session's
        // preset change; only tear down isolated entries or abandoned in-flight fetches.
        if (prevEntry.sessions.size === 0 && (!prevEntry.shared || prevEntry.settled === undefined)) {
          this.entries.delete(previous.entryKey)
          prevEntry.abort.abort()
        }
      }
    }
    const overrideRevision = this.nextOverrideRevision++
    const deltaKey = `delta:${String(sessionId)}:${overrideRevision}`
    this.bindings.set(sessionId, {
      baseScopeKey: scope.scopeKey,
      overrideRevision,
      entryKey: deltaKey,
    })
    this.deps.onLexiconChanged(sessionId)
  }

  /** Drop every cached base and delta entry (e.g. `plugin-manager/changed`, `connection/reset`, disposal). */
  clearAll(): void {
    this.toolRevision += 1
    const affectedSessions = new Set<SessionId>(this.bindings.keys())
    for (const entry of this.entries.values()) {
      for (const sessionId of entry.sessions) affectedSessions.add(sessionId)
      entry.abort.abort()
    }
    this.entries.clear()
    this.bindings.clear()
    for (const sessionId of affectedSessions) {
      this.deps.onLexiconChanged(sessionId)
    }
  }

  private lookupEntry(sessionId: SessionId): SkillCatalogEntry | undefined {
    const scope = this.deps.resolveScope(sessionId)
    const binding = this.bindings.get(sessionId)
    if (binding !== undefined && binding.overrideRevision > 0 && binding.baseScopeKey === scope.scopeKey) {
      return this.entries.get(binding.entryKey)
    }
    return this.entries.get(scope.scopeKey)
  }

  private bindSession(sessionId: SessionId): { entryKey: string; scope: SkillScopeDescriptor } {
    const scope = this.deps.resolveScope(sessionId)
    const existing = this.bindings.get(sessionId)
    if (existing !== undefined && existing.overrideRevision > 0 && existing.baseScopeKey === scope.scopeKey) {
      return {
        entryKey: existing.entryKey,
        scope: {
          ...scope,
          scopeKey: existing.entryKey,
          shared: false,
          presetRevision: `${scope.presetRevision}#delta-${existing.overrideRevision}`,
        },
      }
    }
    if (existing !== undefined && existing.entryKey !== scope.scopeKey) {
      this.entries.get(existing.entryKey)?.sessions.delete(sessionId)
    }
    this.bindings.set(sessionId, {
      baseScopeKey: scope.scopeKey,
      overrideRevision: 0,
      entryKey: scope.scopeKey,
    })
    return { entryKey: scope.scopeKey, scope }
  }
}
