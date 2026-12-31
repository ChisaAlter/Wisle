/**
 * Agent-preset roster store shared by the display surfaces.
 *
 * Options come from one `agentPresets.list` call. Writes target the settings
 * namespace fields the host resolves at creation; the management section is
 * the surface that writes them.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.remote merge into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import { isBuiltInPreset } from './locales.ts'

/** The agent-preset settings namespace on the host wire. */
export const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry'

/** Read and update Chat visibility through the profile settings form.
 * @param ctx Client settings service.
 * @returns The profile preference for showing built-in Chat in this UI.
 */
export function chatSettings(ctx: ClientContext): ConfigForm<{ chatEnabled?: boolean }> {
  return ctx.configForms.get('ui-agent-preset')
}

/** Limit the Chat preference to new choices. Existing sessions retain their labels.
 * @param ctx Client settings service.
 * @param presets Host selection roster.
 * @returns The rows to display and the state of the optional Chat switch.
 */
export function visibleModes(ctx: ClientContext, presets: AgentPresetRoster['presets']): {
  rows: AgentPresetRoster['presets']
  chatEnabled: boolean | undefined
  chatWritable: boolean
} {
  const chat = presets.find(row => row.id === 'chat' && isBuiltInPreset(row))
  if (!chat) return { rows: presets, chatEnabled: undefined, chatWritable: false }
  const settings = chatSettings(ctx).getSnapshot()
  const chatEnabled = chat.isDefault || settings.value?.chatEnabled === true
  return {
    rows: chatEnabled ? presets : presets.filter(row => row !== chat),
    chatEnabled,
    chatWritable: settings.status === 'ready' && settings.writable,
  }
}

/**
 * Persist one preset as the default for sessions created later.
 *
 * The default is a settings field rather than a preset property; the
 * management section writes it here — one home for which namespace and field
 * the host resolves at session creation.
 * @param ctx - the browser plugin context carrying the Remote namespaces.
 * @param id - the preset to make default.
 * @param expectedRevision - optional fence for an automatic correction based on a previous settings read.
 * @returns the failure message, or undefined once the write landed.
 */
export async function writeDefaultPreset(
  ctx: ClientContext,
  id: string,
  expectedRevision?: number,
): Promise<string | undefined> {
  const response = await ctx.remote.settings.update(AGENT_PRESET_SETTINGS_NS, { selectedDefault: id }, expectedRevision)
  return response.ok ? undefined : response.error.message
}

/** One selectable preset. */
export interface AgentPresetOption {
  /** Preset id, written to Settings and the label's fallback. */
  id: string
  /** Display name the preset published, absent when it published none. */
  name?: string
  /** One sentence on what the preset is for. */
  description?: string
}

/** Choice metadata for the menus and the labels of existing Sessions. */
export interface PresetDisplayRoster {
  /** The only presets offered in the picker. */
  options: readonly AgentPresetOption[]
  /** Label metadata for presets the Host does not offer to new Sessions. */
  unavailable?: AgentPresetRoster['unavailable']
}

/** Look up the Host's display metadata for an offered or recorded selection.
 * @param roster Available and historical display metadata from the Host.
 * @param id Recorded preset id.
 * @returns The declared metadata, or undefined when the roster does not know the id.
 */
export function presetMetadata(roster: PresetDisplayRoster, id: string): AgentPresetOption | undefined {
  const { options, unavailable } = roster
  return options.find(option => option.id === id)
    ?? (unavailable !== undefined && Object.hasOwn(unavailable, id) ? unavailable[id] : undefined)
}

/** Name the current selection without adding it to the menu.
 * @param roster Host metadata for this picker.
 * @param id Recorded or staged id.
 * @returns Available metadata or the id itself.
 */
export function currentPreset(roster: PresetDisplayRoster, id: string): AgentPresetOption {
  return presetMetadata(roster, id) ?? { id }
}

/** One roster entry exactly as the host reports it. */
export type RosterPreset = AgentPresetRoster['presets'][number]

/** The roster, or the message to show in its place. */
export type RosterRead = { ok: true; value: AgentPresetRoster } | { ok: false; error: string }

const EMPTY_ROSTER: AgentPresetRoster = { presets: [] }

/**
 * Read the roster, turning a refusal into the message every surface shows.
 * @param ctx - the browser plugin context carrying the Remote namespaces.
 * @returns the roster, or the message to show in its place.
 */
export async function readRoster(ctx: ClientContext): Promise<RosterRead> {
  const result = await ctx.remote.agentPresets.list()
  if (result.ok) return { ok: true, value: result.value }
  // Agent presets are optional: without that service every session uses the
  // Host composition, so callers receive the same empty roster as a mounted
  // service with no configured roots.
  if (result.error.code === 'gateway/invocation-unavailable') return { ok: true, value: EMPTY_ROSTER }
  return { ok: false, error: result.error.message }
}

/**
 * The roster entries as the pickers render them: healthy presets only.
 * @param presets - the roster the host answered with.
 * @returns one option per selectable preset, in roster order.
 */
export function presetOptions(
  presets: readonly { id: string; name?: string; description?: string; broken?: string }[],
): AgentPresetOption[] {
  return presets.filter(preset => preset.broken === undefined).map(preset => ({
    id: preset.id,
    ...preset.name === undefined ? {} : { name: preset.name },
    ...preset.description === undefined ? {} : { description: preset.description },
  }))
}

/** Agent-preset roster snapshot for the display surfaces. */
export interface AgentPresetSettingsState extends PresetDisplayRoster {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
  error: string | null
  /** Host rows before browser Chat filtering, shared with seats so they do not each issue an RPC. */
  presets: readonly RosterPreset[]
  legacyEnabled?: boolean | undefined
  legacyIds?: readonly string[] | undefined
}

const INITIAL: AgentPresetSettingsState = {
  status: 'idle',
  error: null,
  options: [],
  presets: [],
}

/** Reads the roster for the surfaces that only display it. */
export class AgentPresetSettingsController {
  /** Roster snapshot the renderer subscribes to. */
  readonly store: SnapshotStore<AgentPresetSettingsState> = createSnapshotStore(INITIAL)
  /** Host-effective default preset id from the latest roster read. */
  defaultPresetId = ''
  private inFlight: Promise<void> | undefined
  private generation = 0

  /**
   * @param ctx - the browser plugin context (the roster read).
   */
  constructor(
    private readonly ctx: ClientContext,
  ) {}

  private set(patch: Partial<AgentPresetSettingsState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  /**
   * Project a full Host roster into the shared root store without an extra RPC.
   * Keeps `options` unfiltered by the browser Chat switch so historical labels resolve;
   * seats apply {@link visibleModes} to `presets` for their picker options.
   * @param roster - latest Host roster read.
   */
  applyRosterRows(roster: AgentPresetRoster): void {
    this.defaultPresetId = roster.presets.find(preset => preset.isDefault)?.id ?? ''
    this.set({
      status: roster.presets.length === 0 ? 'unavailable' : 'ready',
      error: null,
      presets: roster.presets,
      options: presetOptions(roster.presets),
      unavailable: roster.unavailable,
      legacyEnabled: roster.legacyEnabled,
      legacyIds: roster.legacyIds,
    })
  }

  /**
   * Ensure the shared root roster has been fetched at least once without
   * repeating `agentPresets.list()` across per-session mounts.
   * @returns once the shared snapshot reflects the host.
   */
  async ensureLoaded(): Promise<void> {
    const status = this.store.getSnapshot().status
    if (status === 'ready' || status === 'unavailable') return
    await this.load()
  }

  /**
   * Load the roster. Concurrent reads share one request unless `invalidate` asks
   * for a read started after the caller's change; stale generations never publish.
   * @param invalidate - require a read that starts after this settings change.
   * @returns once the newest roster read settles.
   */
  load(invalidate = false): Promise<void> {
    if (this.inFlight !== undefined) {
      if (invalidate) this.generation++
      return this.inFlight
    }
    this.set({ status: 'loading', error: null })
    const task = (async () => {
      let generation: number
      do {
        generation = this.generation
        const roster = await readRoster(this.ctx)
        if (generation !== this.generation) continue
        if (!roster.ok) {
          this.set({ status: 'error', error: roster.error })
          return
        }
        this.applyRosterRows(roster.value)
      } while (generation !== this.generation)
    })().finally(() => {
      if (this.inFlight === task) this.inFlight = undefined
    })
    this.inFlight = task
    return task
  }

}
