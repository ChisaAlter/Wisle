/**
 * Scoped command-directory cache: splits shared workspace/preset command catalogs
 * into a reusable {@link WorkspaceCapabilityBase} keyed by {@link CapabilityStamp}
 * plus an optional per-session {@link SessionCapabilityDelta} override.
 *
 * Sessions sharing the same canonical workspace, preset, execution target, and
 * permission boundary share a single base pull (0 duplicate `commands/list` RPCs
 * on cold/warm/new-blank switches). Sessions lacking a verifiable workspace key
 * or running under restricted viewer permissions fail closed to a session-isolated
 * bucket so catalogs never leak across workspaces, presets, or permission scopes.
 */
import type { CapabilityStamp, CommandDescriptor } from '@deepseek-ai/dsh-commands/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { resolveCommand } from '@deepseek-ai/dsh-commands/builtin'

export type { CapabilityStamp, CommandDescriptor } from '@deepseek-ai/dsh-commands/types'

/**
 * cold = never pulled; pending = pull in flight with nothing servable;
 * ready = snapshot serving (a soft-invalidate repull keeps this status);
 * failed = last winning pull rejected, snapshot dropped.
 */
export type DirectoryStatus = 'cold' | 'pending' | 'ready' | 'failed'

/** Resolved capability scope for one Session. */
export interface CommandScopeDescriptor {
  /** Stable key identifying the reusable base bucket. */
  readonly scopeKey: string
  /** Whether multiple sessions with this key may share one {@link WorkspaceCapabilityBase}. */
  readonly shared: boolean
  /** Version axes used to construct the bucket's {@link CapabilityStamp}. */
  readonly workspaceRevision: string
  readonly presetRevision: string
  readonly permissionRevision: string
}

/** Injected pull (the service binds command.list off the root connection). */
export type FetchCommands = (sessionId: SessionId) => Promise<readonly CommandDescriptor[]>

/** Optional scope resolver mapping a Session to its real capability scope. */
export type ResolveCommandScope = (sessionId: SessionId) => CommandScopeDescriptor

/** Optional predicate indicating whether a Session is still retained for background repulls. */
export type IsSessionRetained = (sessionId: SessionId) => boolean

/** Optional directory configuration for scope-aware caching. */
export interface CommandDirectoryOptions {
  readonly resolveScope?: ResolveCommandScope
  readonly isRetained?: IsSessionRetained
}

/** One capability bucket (either a shared WorkspaceCapabilityBase or a session-isolated delta cell). */
class Entry {
  state: DirectoryStatus = 'cold'
  commands: readonly CommandDescriptor[] = []
  stamp: CapabilityStamp = Object.freeze({
    workspaceRevision: 'unknown',
    presetRevision: 'default',
    toolRevision: '0',
    permissionRevision: 'default',
  })
  /** Bumped at each pull start; only the latest pull may publish its outcome. */
  epoch = 0
  lastError: unknown
  waiters: Array<() => void> = []
  /** Most recent sessions bound to this bucket, used to pick a live Session on invalidation repulls. */
  readonly sessions = new Set<SessionId>()
}

/** Per-session binding metadata and optional delta isolation state. */
interface SessionBindingRecord {
  /** Last shared scope key observed for this session. */
  baseScopeKey: string
  /**
   * Non-zero when this session explicitly diverged (for example after an
   * `agent-preset/selected` event before its list projection reflects the new preset).
   * Cleared automatically once the session's resolved scope key changes to a new base.
   */
  overrideRevision: number
  /** Active entry key currently serving this session. */
  entryKey: string
}

function defaultScopeFor(sessionId: SessionId): CommandScopeDescriptor {
  const key = `session:${String(sessionId)}`
  return {
    scopeKey: key,
    shared: false,
    workspaceRevision: key,
    presetRevision: 'session',
    permissionRevision: 'session',
  }
}

/** Scope-aware command directory cache. Plain class — the owning service wires events and RPC. */
export class CommandDirectory {
  private readonly entries = new Map<string, Entry>()
  private readonly bindings = new Map<SessionId, SessionBindingRecord>()
  private readonly resolveScope: ResolveCommandScope
  private readonly isRetained: IsSessionRetained
  private toolRevision = 0
  private nextOverrideRevision = 1

  constructor(
    private readonly fetchCommands: FetchCommands,
    options: CommandDirectoryOptions = {},
  ) {
    this.resolveScope = options.resolveScope ?? defaultScopeFor
    this.isRetained = options.isRetained ?? (() => true)
  }

  /**
   * Current cache status for one session (checks its active base or session-delta bucket).
   * @param sessionId - session key.
   * @returns the entry status (cold when never touched and no shared base exists).
   */
  status(sessionId: SessionId): DirectoryStatus {
    const entry = this.lookupEntry(sessionId)
    return entry?.state ?? 'cold'
  }

  /**
   * Return the current {@link CapabilityStamp} serving this session, if ready.
   * @param sessionId - session key.
   */
  stampOf(sessionId: SessionId): CapabilityStamp | undefined {
    const entry = this.lookupEntry(sessionId)
    if (entry === undefined || entry.state !== 'ready') return undefined
    return entry.stamp
  }

  /**
   * Synchronous command lookup over one Session's ready catalog; exact names precede localized aliases.
   * @param sessionId - session key.
   * @param name - typed command spelling without the leading slash.
   * @returns the descriptor, or undefined when absent or the entry is not ready.
   */
  resolve(sessionId: SessionId, name: string): CommandDescriptor | undefined {
    const entry = this.lookupEntry(sessionId)
    if (entry === undefined || entry.state !== 'ready') return undefined
    return resolveCommand(name, entry.commands)
  }

  /** Soft invalidation (commands-changed): background repull once per unique active scope while ready snapshots keep serving. */
  invalidateAll(): void {
    this.toolRevision += 1
    for (const [entryKey, entry] of this.entries) {
      const target = this.pickSessionFor(entry)
      if (target === undefined) {
        // No retained session remains attached to this bucket; drop it so the next
        // real session entering this scope fetches a fresh catalog on demand.
        this.entries.delete(entryKey)
        continue
      }
      void this.refreshEntry(entryKey, entry, target, this.resolveScope(target))
    }
  }

  /**
   * Drop one Session's obsolete composition-specific snapshot (e.g. preset change)
   * without poisoning other sessions still on the old preset, and prewarm its replacement.
   * @param sessionId - Session whose effective command composition changed.
   */
  resetSession(sessionId: SessionId): void {
    const scope = this.resolveScope(sessionId)
    const previous = this.bindings.get(sessionId)
    if (previous !== undefined) {
      this.entries.get(previous.entryKey)?.sessions.delete(sessionId)
    }
    const overrideRevision = this.nextOverrideRevision++
    const deltaKey = `delta:${String(sessionId)}:${overrideRevision}`
    const record: SessionBindingRecord = {
      baseScopeKey: scope.scopeKey,
      overrideRevision,
      entryKey: deltaKey,
    }
    this.bindings.set(sessionId, record)
    const entry = this.entryFor(deltaKey)
    entry.sessions.add(sessionId)
    entry.state = 'cold'
    entry.commands = []
    entry.lastError = undefined
    void this.refreshEntry(deltaKey, entry, sessionId, {
      ...scope,
      scopeKey: deltaKey,
      shared: false,
      presetRevision: `${scope.presetRevision}#delta-${overrideRevision}`,
    })
  }

  /**
   * Hard reset on reconnect: every active scope drops its snapshot (the agent world
   * may have changed shape across the generation) and prewarms once per unique scope.
   */
  resetConnected(): void {
    this.toolRevision += 1
    for (const [entryKey, entry] of this.entries) {
      entry.state = 'cold'
      entry.commands = []
      entry.lastError = undefined
      const target = this.pickSessionFor(entry)
      if (target === undefined) {
        this.entries.delete(entryKey)
        continue
      }
      void this.refreshEntry(entryKey, entry, target, this.resolveScope(target))
    }
  }

  /**
   * Attach `sessionId` to an already-warm (`ready` or `pending`)
   * WorkspaceCapabilityBase without issuing a cold HTTP pull on the session-switch
   * hot path. Cold scopes are fetched on demand when the user opens the `/` menu
   * or submits a slash command.
   * @param sessionId - session key.
   * @returns `true` when an existing base was reused synchronously, `false` when cold.
   */
  attachIfWarm(sessionId: SessionId): boolean {
    const existing = this.lookupEntry(sessionId)
    if (existing === undefined || (existing.state !== 'ready' && existing.state !== 'pending')) {
      return false
    }
    this.bindSession(sessionId)
    return true
  }

  /**
   * Fire-and-forget prewarm of one session. Sessions whose WorkspaceCapabilityBase
   * is already ready or pending reuse it immediately with 0 additional RPCs.
   * @param sessionId - session key.
   */
  warm(sessionId: SessionId): void {
    const { entryKey, entry, scope } = this.bindSession(sessionId)
    if (entry.state === 'cold' || entry.state === 'failed') {
      void this.refreshEntry(entryKey, entry, sessionId, scope)
    }
  }

  /**
   * Start one pull for one session's active bucket. Publishes ready/failed only while it is
   * still the bucket's latest pull (epoch guard); a ready snapshot is not demoted while the pull flies.
   * @param sessionId - session key.
   * @returns settled when this pull's outcome is published or discarded.
   */
  async refresh(sessionId: SessionId): Promise<void> {
    const { entryKey, entry, scope } = this.bindSession(sessionId)
    await this.refreshEntry(entryKey, entry, sessionId, scope)
  }

  /**
   * Strong-wait until one session's catalog is servable (the enter-
   * adjudication "directory must be reached" rule): ready returns at once;
   * cold/failed launch a fresh pull; pending joins the flying one. Rejects
   * when the awaited pull fails or the signal aborts.
   * @param sessionId - session key.
   * @param signal - attempt-scoped abort (the SubmitAttempt signal).
   * @returns the hot command snapshot.
   */
  async ensureReady(sessionId: SessionId, signal: AbortSignal): Promise<readonly CommandDescriptor[]> {
    while (true) {
      const { entryKey, entry, scope } = this.bindSession(sessionId)
      if (entry.state === 'ready') return entry.commands
      if (entry.state !== 'pending') void this.refreshEntry(entryKey, entry, sessionId, scope)
      await settled(entry, signal)
      if (entry.state === 'failed') {
        throw new Error(`command directory warmup failed: ${entry.lastError instanceof Error ? entry.lastError.message : String(entry.lastError)}`)
      }
      // Still pending (the awaited pull was superseded) → wait for the winner.
    }
  }

  /** Non-mutating lookup of the bucket currently serving `sessionId`, if already populated. */
  private lookupEntry(sessionId: SessionId): Entry | undefined {
    const scope = this.resolveScope(sessionId)
    const record = this.bindings.get(sessionId)
    if (record !== undefined) {
      if (record.overrideRevision > 0 && record.baseScopeKey === scope.scopeKey) {
        return this.entries.get(record.entryKey)
      }
      if (record.overrideRevision === 0 && record.baseScopeKey === scope.scopeKey) {
        return this.entries.get(record.entryKey)
      }
    }
    if (scope.shared) return this.entries.get(scope.scopeKey)
    return this.entries.get(scope.scopeKey)
  }

  /** Attach `sessionId` to its current WorkspaceCapabilityBase (or delta override bucket). */
  private bindSession(sessionId: SessionId): { entryKey: string; entry: Entry; scope: CommandScopeDescriptor } {
    const scope = this.resolveScope(sessionId)
    const existing = this.bindings.get(sessionId)
    if (existing !== undefined && existing.overrideRevision > 0 && existing.baseScopeKey === scope.scopeKey) {
      const entry = this.entryFor(existing.entryKey)
      entry.sessions.add(sessionId)
      return {
        entryKey: existing.entryKey,
        entry,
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
    const record: SessionBindingRecord = {
      baseScopeKey: scope.scopeKey,
      overrideRevision: 0,
      entryKey: scope.scopeKey,
    }
    this.bindings.set(sessionId, record)
    const entry = this.entryFor(scope.scopeKey)
    entry.sessions.add(sessionId)
    return { entryKey: scope.scopeKey, entry, scope }
  }

  private async refreshEntry(
    _entryKey: string,
    entry: Entry,
    sessionId: SessionId,
    scope: CommandScopeDescriptor,
  ): Promise<void> {
    const epoch = ++entry.epoch
    const toolRev = String(this.toolRevision)
    if (entry.state !== 'ready') entry.state = 'pending'
    try {
      const commands = await this.fetchCommands(sessionId)
      if (epoch !== entry.epoch) return
      entry.commands = commands
      entry.stamp = Object.freeze({
        workspaceRevision: scope.workspaceRevision,
        presetRevision: scope.presetRevision,
        toolRevision: toolRev,
        permissionRevision: scope.permissionRevision,
        ...scope.shared ? {} : { sessionRevision: String(sessionId) },
      })
      entry.state = 'ready'
      entry.lastError = undefined
    } catch (error) {
      if (epoch !== entry.epoch) return
      entry.commands = []
      entry.state = 'failed'
      entry.lastError = error
    } finally {
      if (epoch === entry.epoch) notifyWaiters(entry)
    }
  }

  private pickSessionFor(entry: Entry): SessionId | undefined {
    for (const candidate of [...entry.sessions]) {
      if (this.isRetained(candidate)) return candidate
      entry.sessions.delete(candidate)
    }
    return undefined
  }

  private entryFor(key: string): Entry {
    let entry = this.entries.get(key)
    if (entry === undefined) {
      entry = new Entry()
      this.entries.set(key, entry)
    }
    return entry
  }
}

/** One settlement tick for one entry: resolves at the next winning publish, rejects on abort. */
function settled(entry: Entry, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const waiter = (): void => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    const onAbort = (): void => {
      entry.waiters = entry.waiters.filter(w => w !== waiter)
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.waiters.push(waiter)
  })
}

function notifyWaiters(entry: Entry): void {
  const woken = entry.waiters
  entry.waiters = []
  for (const wake of woken) wake()
}

/** Normalize an abort into an Error rejection. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('command directory wait aborted')
}
