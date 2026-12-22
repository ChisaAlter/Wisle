/** Shared per-cwd git status cache so lazy titlebar/overflow mounts render immediately. */

import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { GitResult, VcsStatus } from './git-logic.ts'

/** Cached git status payload for one working directory. */
export interface GitStatusCacheEntry {
  /** True after the initial `gitStatus(cwd)` read has settled for this directory. */
  readonly loaded: boolean
  /** Latest status snapshot, or null when unavailable/failed. */
  readonly status: VcsStatus | null
}

/** Underlying IPC functions used to refresh and settle git status. */
export interface GitStatusSource {
  /** Read fast local porcelain status for a directory. */
  gitStatus: (cwd: string) => Promise<VcsStatus | null>
  /** Fetch remote state and read updated status for a directory. */
  gitFetchForStatus: (cwd: string) => Promise<VcsStatus | null>
  /** Read active change-request state for a directory. */
  gitReadPullRequest: (cwd: string) => Promise<GitResult & { pr?: VcsStatus['pr'] }>
}

/** Options controlling cache refresh behavior. */
export interface GitStatusRefreshOptions {
  /** Start a fresh IPC pass even if another non-forced refresh is in flight. */
  readonly force?: boolean
}

/** Store handle shared between `ui-git` plugin lifecycle and `GitActionsControl`. */
export interface GitStatusStoreHandle {
  /** Reactive map of `cwd -> GitStatusCacheEntry`. */
  readonly snapshot: ObservableSnapshot<Readonly<Record<string, GitStatusCacheEntry>>>
  /**
   * Refresh `cwd` using fast `gitStatus`, then merge background fetch and PR reads.
   * @param cwd - workspace working directory.
   * @param options - optional refresh flags.
   * @returns the fast status snapshot.
   */
  refresh: (cwd: string, options?: GitStatusRefreshOptions) => Promise<VcsStatus | null>
  /**
   * Run `gitStatus`, then await both `gitFetchForStatus` and `gitReadPullRequest`.
   * @param cwd - workspace working directory.
   * @returns the merged settled status snapshot.
   */
  settle: (cwd: string) => Promise<VcsStatus | null>
  /**
   * Synchronously apply an authoritative live status snapshot into the cache.
   * @param cwd - workspace working directory.
   * @param next - fresh status snapshot, or null to preserve none.
   */
  applyLive: (cwd: string, next: VcsStatus | null) => void
  /**
   * Track whether an explicit user git mutation is in flight.
   * @param busy - true while an action is running.
   */
  setBusy: (busy: boolean) => void
}

/** Full plugin-owned controller including active-cwd lifecycle methods. */
export interface GitStatusStoreController extends GitStatusStoreHandle {
  /**
   * Update the active session working directory and pre-warm its status cache.
   * @param cwd - current active working directory, or undefined when absent.
   */
  setActiveCwd: (cwd: string | undefined) => void
  /** Refresh the active working directory when idle. */
  refreshActive: () => void
  /** Return whether an explicit git mutation is currently in flight. */
  isBusy: () => boolean
  /** Mark the store disposed so late IPC answers are ignored. */
  dispose: () => void
}

/** Deduplication TTL for `setActiveCwd` so same-workspace session switches skip redundant git IPC. */
export const ACTIVE_CWD_REFRESH_TTL_MS = 15_000

/** Normalize a working directory path for deduplication across slashes, trailing separators, and Windows drive case. */
export function canonicalizeCwd(cwd: string): string {
  const normalized = cwd.trim().replaceAll('\\', '/')
  if (/^[A-Za-z]:\/?$/.test(normalized)) {
    return `${normalized[0]!.toLowerCase()}:/`
  }
  const stripped = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
  if (/^[A-Za-z]:\//.test(stripped)) {
    return `${stripped[0]!.toLowerCase()}${stripped.slice(1)}`
  }
  return stripped
}

/** Merge a new status snapshot with an existing one, keeping PR info on the same ref. */
function mergeStatusKeepingPr(
  prev: VcsStatus | null,
  next: VcsStatus | null,
  preferPrevPr: boolean,
): VcsStatus | null {
  if (next === null) return null
  if (prev?.refName && next.refName === prev.refName) {
    const pr = preferPrevPr ? (prev.pr ?? next.pr ?? null) : (next.pr ?? prev.pr ?? null)
    return { ...next, pr }
  }
  return next
}

/**
 * Create a per-cwd git status cache with token ordering and in-flight coalescing.
 * @param source - git IPC source methods.
 * @returns store controller for plugin background refresh and UI consumption.
 */
export function createGitStatusStore(source: GitStatusSource): GitStatusStoreController {
  const entries = createSnapshotStore<Readonly<Record<string, GitStatusCacheEntry>>>({})
  const seqByCwd = new Map<string, number>()
  const inFlight = new Map<string, Promise<VcsStatus | null>>()
  const lastRefreshAtByCanonical = new Map<string, number>()
  let activeCwd: string | undefined
  let busy = false
  let disposed = false

  const nextToken = (cwd: string): number => {
    const token = (seqByCwd.get(cwd) ?? 0) + 1
    seqByCwd.set(cwd, token)
    return token
  }

  const isCurrent = (cwd: string, token: number): boolean => !disposed && seqByCwd.get(cwd) === token

  const commit = (cwd: string, updater: (prev: GitStatusCacheEntry | undefined) => GitStatusCacheEntry): void => {
    if (disposed) return
    const current = entries.getSnapshot()
    const prev = current[cwd]
    const next = updater(prev)
    if (prev !== undefined && prev.loaded === next.loaded && prev.status === next.status) return
    entries.set({ ...current, [cwd]: next })
  }

  const statusOrNull = (cwd: string): Promise<VcsStatus | null> => source.gitStatus(cwd).catch(() => null)
  const fetchOrNull = (cwd: string): Promise<VcsStatus | null> => source.gitFetchForStatus(cwd).catch(() => null)
  const prOrFailure = (cwd: string): ReturnType<GitStatusSource['gitReadPullRequest']> => (
    source.gitReadPullRequest(cwd).catch(() => ({ ok: false }))
  )

  const refresh = (cwd: string, options: GitStatusRefreshOptions = {}): Promise<VcsStatus | null> => {
    if (disposed) return Promise.resolve(null)
    const pending = options.force === true ? undefined : inFlight.get(cwd)
    if (pending !== undefined) return pending

    const canonical = canonicalizeCwd(cwd)
    lastRefreshAtByCanonical.set(canonical, Date.now())
    const token = nextToken(cwd)
    const run = (async (): Promise<VcsStatus | null> => {
      const next = await statusOrNull(cwd)
      if (!isCurrent(cwd, token)) return next
      commit(cwd, prev => ({
        loaded: true,
        status: mergeStatusKeepingPr(prev?.status ?? null, next, false),
      }))
      void fetchOrNull(cwd).then((fresh) => {
        if (!isCurrent(cwd, token) || fresh === null) return
        commit(cwd, prev => ({
          loaded: true,
          status: mergeStatusKeepingPr(prev?.status ?? null, fresh, true),
        }))
      })
      void prOrFailure(cwd).then((result) => {
        if (!isCurrent(cwd, token) || !result.ok) return
        commit(cwd, prev => (
          prev?.status
            ? { loaded: true, status: { ...prev.status, pr: result.pr ?? null } }
            : prev ?? { loaded: true, status: null }
        ))
      })
      return next
    })().finally(() => {
      if (inFlight.get(cwd) === run) inFlight.delete(cwd)
    })

    inFlight.set(cwd, run)
    return run
  }

  const settle = async (cwd: string): Promise<VcsStatus | null> => {
    if (disposed) return null
    lastRefreshAtByCanonical.set(canonicalizeCwd(cwd), Date.now())
    const token = nextToken(cwd)
    const local = await statusOrNull(cwd)
    if (!isCurrent(cwd, token)) return local
    commit(cwd, prev => ({
      loaded: true,
      status: mergeStatusKeepingPr(prev?.status ?? null, local, false),
    }))
    const [fresh, prResult] = await Promise.all([fetchOrNull(cwd), prOrFailure(cwd)])
    if (!isCurrent(cwd, token)) return local
    const pr = prResult.ok ? (prResult.pr ?? null) : (fresh?.pr ?? local?.pr ?? null)
    const merged = fresh !== null
      ? { ...fresh, pr }
      : (local !== null ? { ...local, pr } : null)
    if (merged !== null) {
      commit(cwd, () => ({ loaded: true, status: merged }))
    }
    return merged
  }

  const applyLive = (cwd: string, next: VcsStatus | null): void => {
    if (disposed) return
    lastRefreshAtByCanonical.set(canonicalizeCwd(cwd), Date.now())
    commit(cwd, prev => ({
      loaded: prev?.loaded ?? next !== null,
      status: mergeStatusKeepingPr(prev?.status ?? null, next, false),
    }))
  }

  return {
    snapshot: entries,
    refresh,
    settle,
    applyLive,
    setBusy: (value) => { busy = value },
    isBusy: () => busy,
    setActiveCwd: (cwd) => {
      const nextCanonical = cwd === undefined ? undefined : canonicalizeCwd(cwd)
      activeCwd = cwd
      if (cwd === undefined || nextCanonical === undefined) return
      const lastRefreshAt = lastRefreshAtByCanonical.get(nextCanonical)
      if (lastRefreshAt !== undefined && Date.now() - lastRefreshAt < ACTIVE_CWD_REFRESH_TTL_MS) {
        return
      }
      void refresh(cwd)
    },
    refreshActive: () => {
      if (busy || activeCwd === undefined) return
      void refresh(activeCwd, { force: true })
    },
    dispose: () => {
      disposed = true
      inFlight.clear()
      seqByCwd.clear()
      lastRefreshAtByCanonical.clear()
      activeCwd = undefined
    },
  }
}
