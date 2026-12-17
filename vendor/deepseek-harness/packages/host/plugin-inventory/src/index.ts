/** Read-only projection of the current Cordis Loader plugin entries. */

import { scheduler } from 'node:timers/promises'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
// Type-only: the optional agent-preset roster resolved through `ctx.get`.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-app-boot'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
// Typert-generated ./typert and ./remote artifacts import Zod at runtime.
import type {} from 'zod'
import type { PluginLocalizedMeta } from '@deepseek-ai/dsh-package-manifest'
import type {
  AgentPresetPluginGroup, AgentPresetPluginRow,
  PluginEntryId,
  PluginFiberPhase,
  PluginInventoryEntry,
  PluginInventorySnapshot,
} from './types.ts'

export type * from './types.ts'

/**
 * Brand an existing Loader-tree entry id at the owning boundary.
 * @param value - the entry id as the Loader tree spells it.
 * @returns the same id as the inventory's branded entry id.
 */
export function pluginEntryId(value: string): PluginEntryId {
  return value as PluginEntryId
}

/** Runtime mirror: FiberState is a cross-package const enum. */
const FIBER_STATE = {
  PENDING: 0 as FiberState.PENDING,
  LOADING: 1 as FiberState.LOADING,
  ACTIVE: 2 as FiberState.ACTIVE,
  FAILED: 3 as FiberState.FAILED,
  DISPOSED: 4 as FiberState.DISPOSED,
  UNLOADING: 5 as FiberState.UNLOADING,
} as const

/** Complete public projection of Cordis Fiber states. */
const FIBER_PHASE = {
  [FIBER_STATE.PENDING]: 'pending',
  [FIBER_STATE.LOADING]: 'loading',
  [FIBER_STATE.ACTIVE]: 'active',
  [FIBER_STATE.FAILED]: 'failed',
  [FIBER_STATE.DISPOSED]: null,
  [FIBER_STATE.UNLOADING]: 'unloading',
} as const satisfies Record<FiberState, PluginFiberPhase>

/** Remote-only service exposing the Loader's current non-group entry state. */
export class PluginInventoryGateway extends TypertRemoteService {
  static inject = ['loader']

  constructor(ctx: Context) {
    super(ctx, 'pluginInventory')
  }

  /**
   * Read the Loader directly on every call. Cordis's internal plugin/status
   * events already maintain Entry.fiber and Fiber.state, so a second cache
   * would only add another lifecycle truth to keep synchronized.
   *
   * When an agent-preset roster is composed, the snapshot also carries each
   * preset's composition rows, because those rows — not the Loader's own
   * entries — are where a deployment that mounts the roster runs its
   * model-facing plugins.
   * @returns Current non-group Loader entries in Loader order, with optional display metadata
   * and per-preset compositions when a roster is composed.
   */
  @Remote('list')
  async list(): Promise<PluginInventorySnapshot> {
    return readPluginInventory(this.ctx, (specifier, parentURL) => this.ctx.get('pluginPackages')?.metaOf(specifier, parentURL))
  }
}

export default PluginInventoryGateway

/** Allow the Host to service interactive requests between synchronous package metadata reads. */
const SLICE_MS = 2

/** Read just the Loader entries, without resolving preset compositions.
 * @param ctx Context with the Loader service.
 * @param metaOf Resolve local metadata for a module and its Loader tree base.
 * @returns Current non-group entries in Loader order.
 */
export async function readPluginEntries(
  ctx: Context, metaOf: (specifier: string, parentURL: string) => PluginInventoryEntry['meta'],
): Promise<PluginInventoryEntry[]> {
  // Capture mutable Loader state before yielding; a reload may otherwise change the iterator mid-read.
  const snapshot = [...ctx.loader.entries()].filter(entry => !entry.options.group).map(entry => ({
    entryId: pluginEntryId(entry.id), moduleName: entry.options.name, enabled: !entry.disabled,
    base: entry.parent.tree.ctx.baseUrl, fiber: entry.fiber,
    fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state],
  }))
  const entries: PluginInventoryEntry[] = []
  let deadline = performance.now() + SLICE_MS
  for (const { base, fiber, ...entry } of snapshot) {
    if (performance.now() >= deadline) {
      await scheduler.yield()
      deadline = performance.now() + SLICE_MS
    }
    const meta = base === undefined ? undefined : metaOf(entry.moduleName, base)
    let diagnostic: string | undefined
    if (fiber !== undefined && entry.fiberPhase === 'failed') {
      try { await fiber.await() } catch (error) { diagnostic = error instanceof Error ? error.message : String(error) }
    }
    entries.push({
      ...entry,
      ...diagnostic === undefined ? {} : { diagnostic },
      ...meta === undefined ? {} : { meta },
    })
  }
  return entries
}

/** Read current Loader entries and optional preset compositions.
 * @param ctx Context with the Loader service.
 * @param metaOf Display metadata for a module specifier and resolution base, or undefined when there is none.
 * @returns Current entry states, read from the Loader on every call, with the display metadata `metaOf` supplies.
 */
export async function readPluginInventory(
  ctx: Context,
  metaOf?: (specifier: string, parentURL: string) => PluginInventoryEntry['meta'],
): Promise<PluginInventorySnapshot> {
  const packages = ctx.get('pluginPackages')
  const resolveMeta = metaOf ?? ((specifier: string, base: string) => packages?.metaOf(specifier, base))
  const entries = await readPluginEntries(ctx, resolveMeta)
  const presets = ctx.get('agentPresets')
  const management = ctx.get('pluginManager') === undefined ? {} : { managementAvailable: true }
  if (presets === undefined) return { entries, ...management }
  const agentPresets: AgentPresetPluginGroup[] = []
  let deadline = performance.now() + SLICE_MS
  for (const composition of await presets.compositionInventory()) {
    const rows: AgentPresetPluginRow[] = []
    for (const { fiberState, ...row } of composition.rows) {
      if (performance.now() >= deadline) {
        await scheduler.yield()
        deadline = performance.now() + SLICE_MS
      }
      const meta = ctx.baseUrl === undefined ? undefined : resolveMeta(row.moduleName, ctx.baseUrl)
      rows.push({
        ...row,
        fiberPhase: fiberState === undefined ? null : FIBER_PHASE[fiberState],
        ...meta === undefined ? {} : { meta },
      })
    }
    agentPresets.push({ ...composition, rows })
  }
  return { entries, agentPresets, ...management }
}
