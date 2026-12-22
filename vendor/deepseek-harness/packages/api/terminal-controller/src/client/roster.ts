/**
 * Connection-wide GlobalRuntimeActivityFeed for terminal rosters.
 * Keeps a single long-lived `terminal/watch(undefined)` stream per window so
 * switching between sessions never opens or cancels WebSocket streams, while
 * multiplexing per-session terminal updates (including Agent terminal auto-open/close)
 * and honoring owner-only access boundaries.
 */
import { RemoteStreamCarrierError, type ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TerminalRemote } from './model.ts'
import type { SessionTerminalActivitySummary, WebTerminalInfo } from '../types.ts'

/** Receives each whole roster; a listener added to a live feed first receives its latest roster. */
export type TerminalRosterListener = (terminals: readonly WebTerminalInfo[]) => void

/** Optional policy controlling the terminal roster feed transport. */
export interface TerminalRostersOptions {
  /**
   * Whether this window may subscribe to the owner-only `terminal/watch` stream.
   * Returning `false` (for example on a LiveShare viewer) prevents opening any stream.
   */
  readonly canWatch?: () => boolean
}

const EMPTY_ROSTER: readonly WebTerminalInfo[] = Object.freeze([])

/** Shallow equality check on terminal info snapshots to avoid redundant listener notifications. */
function rostersEqual(a: readonly WebTerminalInfo[], b: readonly WebTerminalInfo[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.id !== right.id
      || left.state !== right.state
      || left.control !== right.control
      || left.origin !== right.origin
      || left.title !== right.title
      || left.exitCode !== right.exitCode
      || left.cols !== right.cols
      || left.rows !== right.rows
      || left.error !== right.error
    ) return false
  }
  return true
}

/**
 * Shares one connection-wide Host terminal activity stream across every watched Session
 * in this window. Switching sessions only updates in-memory listener sets (0 WS open,
 * 0 WS cancel); the single stream stays alive until {@link TerminalRosters.dispose}.
 */
export class TerminalRosters {
  private readonly listenersBySession = new Map<SessionId, Set<TerminalRosterListener>>()
  private readonly latestBySession = new Map<SessionId, readonly WebTerminalInfo[]>()
  private readonly stopping = new Set<Promise<void>>()
  private readonly canWatch: () => boolean
  private hasSnapshot = false
  private disposed = false
  private streamDispose: (() => Promise<void>) | undefined
  /** Tracks whether a watcher has ever activated the global feed so resume() only reopens active feeds. */
  private activated = false

  /**
   * @param gateway - Client Remote carrier captured while the plugin context is current.
   * @param remote - generated terminal namespace.
   * @param received - shared state update applied before listeners run.
   * @param failed - diagnostic sink for listener and stream failures.
   * @param options - optional access gate.
   */
  constructor(
    private readonly gateway: Pick<ClientRemote, '$stream'>,
    private readonly remote: Pick<TerminalRemote, 'watch'>,
    private readonly received: (sessionId: SessionId, terminals: readonly WebTerminalInfo[]) => void,
    private readonly failed: (error: unknown) => void,
    options: TerminalRostersOptions = {},
  ) {
    this.canWatch = options.canWatch ?? (() => true)
  }

  /**
   * Eagerly open the single connection-wide global activity stream once owner
   * access is confirmed (at workbench boot), so the first session switch incurs
   * 0 WebSocket stream opens or cancels.
   */
  prewarm(): void {
    if (this.disposed || !this.canWatch()) return
    this.activated = true
    if (this.streamDispose === undefined) this.openGlobal()
  }

  /**
   * Watch one Session's terminals through the shared global activity stream.
   * @param sessionId - watched Session.
   * @param listener - called with every roster change while watched.
   * @returns the release (detaches only this listener; never tears down the shared global stream).
   */
  watch(sessionId: SessionId, listener: TerminalRosterListener): () => void {
    if (this.disposed || !this.canWatch()) return () => {}
    let listeners = this.listenersBySession.get(sessionId)
    if (listeners === undefined) {
      listeners = new Set()
      this.listenersBySession.set(sessionId, listeners)
    }
    listeners.add(listener)
    this.activated = true
    if (this.streamDispose === undefined) this.openGlobal()
    if (this.hasSnapshot) {
      this.notify(listener, this.latestBySession.get(sessionId) ?? EMPTY_ROSTER)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.listenersBySession.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listenersBySession.delete(sessionId)
    }
  }

  /** Read the lightweight activity summary for one Session from the shared global feed. */
  activitySummary(sessionId: SessionId): SessionTerminalActivitySummary {
    const terminals = this.latestBySession.get(sessionId) ?? EMPTY_ROSTER
    let activeTerminalCount = 0
    let agentTerminalCount = 0
    for (const info of terminals) {
      if (info.state === 'running') activeTerminalCount += 1
      if (info.origin === 'agent') agentTerminalCount += 1
    }
    return {
      sessionId,
      terminalCount: terminals.length,
      activeTerminalCount,
      agentTerminalCount,
    }
  }

  /**
   * Reopen the global stream if it failed while active, for example after connection reset.
   */
  resume(): void {
    if (this.disposed || !this.activated || !this.canWatch()) return
    if (this.streamDispose === undefined) this.openGlobal()
  }

  /**
   * Stop the shared global stream and clear listeners.
   * @returns after the stream has closed.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.activated = false
    this.listenersBySession.clear()
    this.latestBySession.clear()
    this.hasSnapshot = false
    const dispose = this.streamDispose
    this.streamDispose = undefined
    if (dispose !== undefined) this.track(dispose())
    await Promise.all(this.stopping)
  }

  private openGlobal(): void {
    const name = 'terminal global activity feed'
    const watch = this.remote.watch as (sessionId: SessionId | undefined, signal?: AbortSignal) => ReturnType<TerminalRemote['watch']>
    const stream = this.gateway.$stream<WebTerminalInfo[]>({
      name,
      open: signal => watch(undefined, signal),
      // The global feed has no natural end while the window lives: an end after the first frame is a carrier interruption.
      ended: accepted => accepted
        ? new RemoteStreamCarrierError(`${name} ended before release`)
        : new Error(`${name} ended before its first frame`),
    })
    const dispose = (): Promise<void> => stream.dispose()
    this.streamDispose = dispose
    void (async () => {
      try {
        for await (const item of stream) {
          this.applyGlobalFrame(item.value)
          item.accept()
        }
      } catch (error) {
        // Disposal ends the stream without an error, so every caught failure is a live stream failure.
        if (!this.disposed) this.failed(error)
      } finally {
        if (this.streamDispose === dispose) {
          this.streamDispose = undefined
          this.track(dispose())
        }
      }
    })()
  }

  private applyGlobalFrame(allTerminals: readonly WebTerminalInfo[]): void {
    const firstFrame = !this.hasSnapshot
    this.hasSnapshot = true
    const grouped = new Map<SessionId, WebTerminalInfo[]>()
    const untagged: WebTerminalInfo[] = []
    for (const info of allTerminals) {
      if (info.sessionId === undefined) {
        untagged.push(info)
        continue
      }
      let bucket = grouped.get(info.sessionId)
      if (bucket === undefined) {
        bucket = []
        grouped.set(info.sessionId, bucket)
      }
      bucket.push(info)
    }
    // Compatibility fallback for single-session fixtures that omit `sessionId` on items.
    if (untagged.length > 0 && grouped.size === 0) {
      for (const sessionId of this.listenersBySession.keys()) {
        grouped.set(sessionId, untagged)
      }
    }

    const affected = new Set<SessionId>([
      ...this.latestBySession.keys(),
      ...grouped.keys(),
      ...this.listenersBySession.keys(),
    ])

    for (const sessionId of affected) {
      const next = grouped.get(sessionId) ?? EMPTY_ROSTER
      const prev = this.latestBySession.get(sessionId)
      if (next.length === 0) {
        this.latestBySession.delete(sessionId)
      } else {
        this.latestBySession.set(sessionId, next)
      }
      const changed = prev === undefined
        ? (firstFrame && this.listenersBySession.has(sessionId)) || next.length > 0
        : !rostersEqual(prev, next)
      if (!changed) continue
      this.received(sessionId, next)
      const listeners = this.listenersBySession.get(sessionId)
      if (listeners === undefined) continue
      for (const listener of [...listeners]) this.notify(listener, next)
    }
  }

  private notify(listener: TerminalRosterListener, terminals: readonly WebTerminalInfo[]): void {
    try { listener(terminals) } catch (error) { this.failed(error) }
  }

  private track(disposal: Promise<void>): void {
    const stopping = disposal.finally(() => { this.stopping.delete(stopping) })
    this.stopping.add(stopping)
  }
}
