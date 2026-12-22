/** Session-addressed, cold-readable skill catalog Remote. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { CapabilityStamp } from '@deepseek-ai/dsh-commands/types'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { isUserInvocable, type SkillRegistry } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-working-directory'
import { scopeOf, scopeParentOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SkillEntry, SkillListRequest, SkillListValue } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the Session-addressed `skills` Remote namespace. */
    sessionSkillCatalog: SessionSkillCatalog
  }
}

/** Normalize a workspace directory path into a stable cross-platform cache key segment. */
export function canonicalizeSkillCwd(cwd: string): string {
  const normalized = cwd.trim().replaceAll('\\', '/')
  const withoutTrailing = normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/u.test(normalized)
    ? normalized.replace(/\/+$/u, '')
    : normalized
  return /^[A-Za-z]:/u.test(withoutTrailing)
    ? `${withoutTrailing[0]!.toLowerCase()}${withoutTrailing.slice(1)}`
    : withoutTrailing
}

/**
 * Host service backing `ctx.remote.skills` without activating a cold Agent.
 * Deduplicates concurrent in-flight reads per `(canonicalCwd, preset, scope, registry)`
 * while delegating steady-state FS-watcher-backed caching to `SkillRegistry`, and
 * publishes `CapabilityStamp` metadata invalidated on `plugin-manager/changed`.
 */
export class SessionSkillCatalog extends TypertRemoteService {
  static inject = ['agents', 'sessionQuery', 'typert', 'workingDirectory']

  private pluginRevision = 0
  private readonly inFlight = new Map<string, Promise<readonly SkillEntry[]>>()
  private readonly scopeIds = new WeakMap<ScopeKey, number>()
  private readonly registryIds = new WeakMap<SkillRegistry, number>()
  private nextObjectId = 1

  /** @param ctx - Host context carrying Session reads and optional skill/preset services. */
  constructor(ctx: Context) {
    super(ctx, 'sessionSkillCatalog', { namespace: 'skills' })
    ctx.on('plugin-manager/changed' as never, () => {
      this.invalidateAll()
    })
  }

  /** Bump the capability revision and drop any in-flight deduplication handles. */
  invalidateAll(): void {
    this.pluginRevision += 1
    this.inFlight.clear()
  }

  /** Compute the stable {@link CapabilityStamp} for a resolved workspace/preset scope. */
  capabilityStampFor(cwd: string, agentPreset: string | undefined, permissionRevision: string = 'default'): CapabilityStamp {
    return Object.freeze({
      workspaceRevision: canonicalizeSkillCwd(cwd),
      presetRevision: agentPreset ?? 'default',
      toolRevision: String(this.pluginRevision),
      permissionRevision,
    })
  }

  /**
   * List the user-invocable skills visible to one Session composition.
   * @param request - Session identity whose cwd and preset select the catalog view.
   * @param signal - caller lifetime carried by the Remote transport; admitted catalog reads retain their existing completion semantics.
   * @returns user-invocable skill metadata without loading skill bodies.
   * @throws RemoteError when the Session cannot be inspected or no registry can serve it.
   */
  @Remote
  async list(request: SkillListRequest, signal: AbortSignal): Promise<SkillListValue> {
    const { sessionId } = request
    let cwd: string
    let agentPreset: string | undefined
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId)
      if (observation.projections === undefined) {
        throw new Error('skill catalog requires a projected Session observation')
      }
      cwd = observation.projections.values.workingDirectory
        ?? observation.header.cwd
        ?? this.ctx.workingDirectory.defaultDirectory
      agentPreset = observation.projections.values.agentPreset ?? undefined
      const live = this.ctx.agents.get(sessionId)
      if (live !== undefined) cwd = await this.ctx.workingDirectory.ensure(live, signal)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `session "${sessionId}" could not be inspected: ${String(error)}`,
        {},
      )
    }

    const live = this.ctx.agents.get(sessionId)
    const presets = this.ctx.get('agentPresets')
    const scoped = live === undefined ? undefined : presets?.serviceFor(live, 'skills')
    const skillRegistry = scoped ?? this.ctx.get('skills')
    if (skillRegistry === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'skill registry is absent: neither this session\'s agent preset nor the host composition mounts @deepseek-ai/dsh-skill',
        {},
      )
    }

    await using lease = live === undefined ? await this.scopeFor(agentPreset) : undefined
    // Use the stable preset generation ScopeKey (not the per-session live Agent instance)
    // so every Session in the same workspace and preset shares one SkillRegistry cache entry.
    const liveScope = live === undefined ? undefined : scopeParentOf(scopeOf(live.ctx) ?? live)
    const scope = liveScope ?? lease?.key
    const stamp = this.capabilityStampFor(cwd, agentPreset)
    // A per-agent scoped registry (distinct from the host global registry) stays isolated
    // via its registry object identity so concurrent reads never mix across registries.
    const cacheKey = this.cacheKeyFor(stamp, skillRegistry, scope)
    let pending = this.inFlight.get(cacheKey)
    if (pending === undefined) {
      pending = (async () => {
        const listed = (await skillRegistry.list({ cwd, scope })).filter(isUserInvocable)
        return Object.freeze(listed.map(skill => Object.freeze({
          name: skill.name,
          ...skill.path === undefined ? {} : { path: skill.path },
          description: skill.description,
          ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
          modelInvocable: skill.invocation.modelInvocable,
        })))
      })()
      this.inFlight.set(cacheKey, pending)
      const clear = (): void => {
        if (this.inFlight.get(cacheKey) === pending) this.inFlight.delete(cacheKey)
      }
      pending.then(clear, clear)
    }
    try {
      const skills = await pending
      return { skills: [...skills] }
    } catch (error: unknown) {
      throw new RemoteError('gateway/internal', `skill listing failed: ${String(error)}`, {})
    }
  }

  private cacheKeyFor(stamp: CapabilityStamp, registry: SkillRegistry, scope: ScopeKey | undefined): string {
    const regId = this.objectId(this.registryIds, registry)
    const scopeId = scope === undefined ? 0 : this.objectId(this.scopeIds, scope)
    return `${stamp.workspaceRevision}\u0000${stamp.presetRevision}\u0000${stamp.toolRevision}\u0000${regId}\u0000${scopeId}`
  }

  private objectId<T extends object>(table: WeakMap<T, number>, value: T): number {
    let id = table.get(value)
    if (id === undefined) {
      id = this.nextObjectId++
      table.set(value, id)
    }
    return id
  }

  /** Resolve a live or standing preset scope without creating an Agent. */
  private async scopeFor(
    agentPreset: string | undefined,
  ): Promise<({ key: ScopeKey } & AsyncDisposable) | undefined> {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) return undefined
    try {
      return await presets.acquireScope(agentPreset)
    } catch {
      // An unknown or unusable recorded preset falls back to the global registry.
      return undefined
    }
  }
}

export default SessionSkillCatalog
