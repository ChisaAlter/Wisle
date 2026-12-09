/**
 * Host transport for Web client graph changes and rebuilt bundles. One interval
 * stat-polls every graph row's client bundle (polling by design: network mounts
 * deliver no inotify events) and reports changes through
 * `clientModules.rebuilt(id)`; the `pluginEvents` Remote stream delivers graph,
 * rebuild, and synced configuration changes to the browser half (src/client/).
 * The Web composition mounts this transport for live graph updates;
 * a development rebuild watcher also supplies bundle changes.
 */
import { statSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Type import carries the clientModules Context merge.
import type { ClientArtifactBaseline } from '@deepseek-ai/dsh-client-modules'
import { PluginEvents } from './plugin-events.ts'

export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'client-hmr'

/** Required service: the client graph. */
export const inject = ['clientModules']

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
  /** Bundle stat-poll interval in milliseconds (default 500, the build-side watcher's polling default). */
  pollIntervalMs?: number
  /** Consecutive quiet polls across all watched bundles required before flushing a changed batch (default 2). */
  settlePolls?: number
}

export const Config: z<Config> = z.object({
  pollIntervalMs: z.number().step(1).min(1).default(500),
  settlePolls: z.number().step(1).min(1).default(2),
})

/** Bootstrap module id flushed first in a multi-package rebuild batch so the page reloads cleanly before tearing down live UI. */
const BOOTSTRAP_PACKAGE_ID = '@deepseek-ai/dsh-client-modules'

type WatchedBundleStat = Omit<ClientArtifactBaseline, 'path'>

type WatchedBundle = {
  -readonly [K in keyof ClientArtifactBaseline]: ClientArtifactBaseline[K]
} & {
  dirty: boolean
  /** Latest stat observed that differs from the last published baseline, awaiting batch stability. */
  pending: WatchedBundleStat | undefined
}

/** Snapshot the executable bundle metadata that drives reloads. */
function bundleStat(path: string): WatchedBundleStat {
  const bundle = statSync(path)
  return { mtimeMs: bundle.mtimeMs, ctimeMs: bundle.ctimeMs, size: bundle.size }
}

/** Whether the executable bundle metadata is unchanged since its last publication. */
function sameBundleStat(left: WatchedBundleStat, right: WatchedBundleStat): boolean {
  return left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.size === right.size
}

/**
 * Mount bundle watches and the plugin-events Remote service.
 * @param ctx - host plugin context carrying clientModules and webServer.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery's .default() guarantees the fields are set after validation.
  const pollIntervalMs = config.pollIntervalMs as number
  const settlePolls = config.settlePolls as number

  // --- bundle watch: one HMR-owned stat poll with batch stability debounce -
  const watched = new Map<string, WatchedBundle>()
  let quietPolls = 0

  const publish = (id: string, watch: WatchedBundle, current: WatchedBundleStat): void => {
    try {
      ctx.clientModules.rebuilt(id)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        watch.dirty = true
        return
      }
      ctx.logger.warn(error)
    }
    watch.mtimeMs = current.mtimeMs
    watch.ctimeMs = current.ctimeMs
    watch.size = current.size
    watch.dirty = false
    watch.pending = undefined
  }

  const watchRow = (id: string, baseline: ClientArtifactBaseline): void => {
    const watch: WatchedBundle = { ...baseline, dirty: false, pending: undefined }
    watched.set(id, watch)
    let current: WatchedBundleStat
    try {
      current = bundleStat(baseline.path)
    } catch (error) {
      watch.dirty = true
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.logger.warn(error)
      return
    }
    // The module host captured its baseline before reading the bytes in the
    // startup batch. Only a mismatch crosses into generation publication.
    if (!sameBundleStat(current, watch)) publish(id, watch, current)
  }

  const pollWatches = (): void => {
    let anyActivity = false
    const pendingBatch: [string, WatchedBundle, WatchedBundleStat][] = []

    for (const [id, watch] of watched) {
      let current: WatchedBundleStat
      try {
        current = bundleStat(watch.path)
      } catch (error) {
        watch.dirty = true
        watch.pending = undefined
        anyActivity = true
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.logger.warn(error)
        continue
      }

      if (watch.pending !== undefined) {
        if (!sameBundleStat(current, watch.pending)) {
          watch.pending = !watch.dirty && sameBundleStat(current, watch) ? undefined : current
          anyActivity = true
        }
      } else if (watch.dirty || !sameBundleStat(current, watch)) {
        watch.pending = current
        anyActivity = true
      }

      if (watch.pending !== undefined) {
        pendingBatch.push([id, watch, watch.pending])
      }
    }

    if (pendingBatch.length === 0 || anyActivity) {
      quietPolls = 0
      return
    }

    quietPolls += 1
    if (quietPolls < settlePolls) return
    quietPolls = 0

    // Flush the bootstrap package first when a full build rewrote it alongside UI bundles,
    // so the browser initiates a clean full-page reload before tearing down live plugins.
    pendingBatch.sort(([left], [right]) => {
      if (left === BOOTSTRAP_PACKAGE_ID) return -1
      if (right === BOOTSTRAP_PACKAGE_ID) return 1
      return 0
    })

    for (const [id, watch, current] of pendingBatch) {
      watch.pending = undefined
      // Stat-before-publication preserves a detectable older baseline for
      // writes that land during the read. The preset stamps the entry after
      // sibling chunks, so a completed build supplies the final stat change.
      publish(id, watch, current)
    }
  }

  // Diff the watch set against the current graph: drop watches for removed
  // rows (or rows whose bundle path moved), add watches for new rows.
  const syncWatches = (): void => {
    const rows = new Map<string, ClientArtifactBaseline>()
    for (const row of ctx.clientModules.graph().entries) {
      const watch = ctx.clientModules.artifactBaseline(row.id)
      if (watch !== undefined) rows.set(row.id, watch)
    }
    for (const [id, watch] of watched) {
      if (rows.get(id)?.path === watch.path) continue
      watched.delete(id)
    }
    for (const [id, watch] of rows) {
      if (!watched.has(id)) watchRow(id, watch)
    }
  }

  ctx.effect(() => {
    // Initial sync covers rows already in the graph; the subscription covers
    // rows arriving later (boot-window activations, including this plugin's
    // own row; bootstrap revisions also reach page diagnostics).
    syncWatches()
    const unsubscribe = ctx.clientModules.onGraphChanged(syncWatches)
    const timer = setInterval(pollWatches, pollIntervalMs)
    timer.unref()
    return () => {
      unsubscribe()
      clearInterval(timer)
      watched.clear()
      quietPolls = 0
    }
  }, 'client-hmr: bundle watches')

  ctx.plugin(PluginEvents)
}
