/**
 * Session-mode surface plugin, browser half — four surfaces over one roster:
 * a chip on the new-session screen for the session about to start, a chip in
 * the composer of a started session whose preset can still change, a
 * read-only label in the session header, and a settings section that lists
 * the modes (selection, the new-task default, Chat and Legacy switches, a
 * read-only view of each declared composition, and the way into Agent Mode
 * to author a mode or a plugin).
 *
 * A running session keeps the composition its turns began under (the host
 * switches a session's preset only before a turn starts under the recorded
 * one). A session with turns and no recorded preset, such as an imported
 * conversation, still has that choice ahead of it, so its composer carries
 * the chip with a notice until dismissed.
 *
 * Coding Tools (General settings) no longer filters session modes: the
 * settings switches and `agent-preset-registry` availability own visibility.
 */

// Type-only: pulls the Session Controller service merge (ctx.sessions).
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (the settings invalidation rides the allowlist) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the Workspace UI navigation service merge (ctx.uiWorkspace).
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { AgentPresetLabel } from './AgentPresetLabel.tsx'
import { CreatePluginMenuItem } from './CreatePluginMenuItem.tsx'
import type { AgentPresetLabelInjected } from './AgentPresetLabel.tsx'
import { AgentPresetComposerSeat } from './AgentPresetComposerSeat.tsx'
import type { AgentPresetComposerSeatInjected } from './AgentPresetComposerSeat.tsx'
import { createComposerNoticeStore, createComposerNoticeYieldStore } from './composer-notice-store.ts'
import { AgentPresetSeat } from './AgentPresetSeat.tsx'
import type { AgentPresetSeatInjected } from './AgentPresetSeat.tsx'
import { AgentPresetSection } from './AgentPresetSection.tsx'
import type { AgentPresetSectionInjected } from './AgentPresetSection.tsx'
import { AgentPresetSeatController, type AgentPresetStage } from './seat-store.ts'
import { AgentPresetSectionController } from './section-store.ts'
import { en, ja, es, fr, de, ru, pt, zh, type AgentPresetSettingsKey } from './locales.ts'
import { AGENT_PRESET_SETTINGS_NS, AgentPresetSettingsController, chatSettings } from './settings-store.ts'
import { analyticsMode } from './analytics.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Agent-preset surface copy. */
    'settings.agentPreset': AgentPresetSettingsKey
  }
}

export type { AgentPresetComposerSeatInjected, AgentPresetComposerSeatProps } from './AgentPresetComposerSeat.tsx'
export type { AgentPresetLabelInjected, AgentPresetLabelProps } from './AgentPresetLabel.tsx'
export type { AgentPresetSeatInjected, AgentPresetSeatProps } from './AgentPresetSeat.tsx'
export type { AgentPresetSectionInjected, AgentPresetSectionProps } from './AgentPresetSection.tsx'
export type { AgentPresetSeatState } from './seat-store.ts'
export type { AgentPresetSectionState, PresetView } from './section-store.ts'
export type { AgentPresetOption, AgentPresetSettingsState } from './settings-store.ts'
export { AGENT_PRESET_SETTINGS_NS, writeDefaultPreset } from './settings-store.ts'

/** Required services (cordis fiber inject); `uiResponsive` owns the hero chip's `useMediaQuery` prop. */
export const inject = [
  'slots', 'sessions', 'locale', 'remote', 'remote.agentPresets', 'remote.settings', 'configForms', 'uiResponsive',
]

/**
 * Mount the roster surfaces: hero chip, composer chip, session-header label, settings section.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const toolsSettings = ctx.configForms.get<{ enabled: boolean }>('ui-settings')
  const presetSettings = ctx.configForms.get(AGENT_PRESET_SETTINGS_NS)
  const controller = new AgentPresetSettingsController(ctx)
  const staged: AgentPresetStage = { id: undefined, introduce: false }
  const seats = new WeakMapWithValues<SessionBinding, AgentPresetSeatController>()
  const boundSeatDisposers = new Set<() => Promise<void>>()
  ctx.effect(() => async () => {
    await Promise.all([...boundSeatDisposers].map(dispose => dispose()))
  }, 'ui-agent-preset: bound selections')
  const unboundSeat = new AgentPresetSeatController(ctx, () => undefined, staged, controller)
  const seatFor = (binding: SessionBinding): AgentPresetSeatController => {
    const existing = seats.get(binding)
    if (existing !== undefined) return existing
    const seat = new AgentPresetSeatController(ctx, () => {
      if (ctx.sessions.binding(binding.sessionId) !== binding) return undefined
      const summary = ctx.sessions.list.getSnapshot().byId[binding.sessionId]
      return summary !== undefined
        && (ctx.sessions.retainInfo(binding.sessionId).getSnapshot().retainedBy.mainView ?? 0) > 0
        ? summary
        : undefined
    }, staged, controller)
    seats.set(binding, seat)
    const dispose = binding.ctx.effect(() => {
      const stop = ctx.sessions.list.subscribe(() => { void seat.apply() })
      return () => {
        stop()
        seats.delete(binding)
        boundSeatDisposers.delete(dispose)
      }
    }, 'ui-agent-preset: Provider binding')
    boundSeatDisposers.add(dispose)
    return seat
  }
  const section = new AgentPresetSectionController(ctx)
  const composerNoticeDismissed = createComposerNoticeStore()
  const composerNoticeYielded = createComposerNoticeYieldStore()
  const mainBlank = () => Object.values(ctx.sessions.list.getSnapshot().byId)
    .find(session => session.blank && !session.presentation?.owner && (session.retainedBy.mainView ?? 0) > 0)
  const mainBlankSeat = (): AgentPresetSeatController | undefined => {
    const summary = mainBlank()
    const binding = summary === undefined ? undefined : ctx.sessions.binding(summary.id)
    return binding === undefined ? undefined : seatFor(binding)
  }

  ctx.effect(() => ctx.locale.register('settings.agentPreset', { zh, en, ja, es, fr, de, ru, pt }), 'ui-agent-preset: settings row dictionaries')

  ctx.effect(() => {
    // Seats share the root controller's roster snapshot; an opened section refreshes alongside it.
    const syncSeatsFromRoster = (): void => {
      void unboundSeat.syncFromRoster()
      for (const seat of seats.values) void seat.syncFromRoster()
    }
    let disposed = false
    const refresh = (): void => {
      if (disposed) return
      void controller.load(true)
      if (section.store.getSnapshot().status !== 'idle') void section.load(true)
    }
    const chat = chatSettings(ctx)
    let previous = chat.getSnapshot()
    const disposers = [
      controller.store.subscribe(syncSeatsFromRoster),
      chat.subscribe(() => {
        const current = chat.getSnapshot()
        if (current.revision === previous.revision && current.status === previous.status && current.writable === previous.writable) return
        previous = current
        refresh()
      }),
      ctx.remote.$on('settings/document-updated', (ns) => {
        if (ns !== AGENT_PRESET_SETTINGS_NS) return
        refresh()
      }),
      presetSettings.subscribe(() => {
        if (disposed) return
        const state = section.store.getSnapshot()
        if (state.status !== 'idle' && state.settingsRevision !== presetSettings.getSnapshot().revision) void section.load(true)
      }),
      ctx.on('connection/reset', refresh),
    ]
    return () => {
      disposed = true
      for (const dispose of disposers) dispose()
    }
  }, 'ui-agent-preset: settings refresh')

  // Stable outer trampolines: cached root inject faces never capture an inner
  // scope closure, and buttons read liveness from `section.store.creatorAvailable`.
  const t = ctx.locale.bind('settings.agentPreset')
  let modeDraftFlow: ((prompt: string) => void) | undefined
  const startModeDraft = (): void => { modeDraftFlow?.(t('modePrompt')) }
  const startPluginDraft = (): void => { modeDraftFlow?.(t('pluginPrompt')) }

  ctx.inject(['slots', 'conversation', 'sessions', 'uiWorkspace'], (scope: ClientContext) => {
    const seatInjected = (sessionId: SessionId | undefined): AgentPresetSeatInjected => {
      const binding = sessionId === undefined ? undefined : ctx.sessions.binding(sessionId)
      const seat = binding === undefined ? unboundSeat : seatFor(binding)
      return {
        hooks: { agentPresetSeat: seat.store },
        load: () => seat.load(),
        select: async (id: string) => {
          const state = seat.store.getSnapshot()
          const from = analyticsMode(state.current)
          const to = analyticsMode(id)
          const enabled = toolsSettings.getSnapshot().value?.enabled
          const outcome = await seat.select(id)
          // A bound pick counts once the Host applies it; an unbound pick counts when staged for the next Session.
          const accepted = outcome.kind === 'applied' || (outcome.kind === 'staged' && sessionId === undefined)
          if (accepted && from !== undefined && to !== undefined && to !== 'other' && from !== to && enabled !== undefined) {
            ctx.get('productAnalytics')?.track('agent_preset_switch', {
              switch_from: from, switch_to: to, code_work_view_enabled: enabled,
            })
          }
          return outcome.kind === 'refused' ? outcome.reason : undefined
        },
        dismissRefusal: (error) => { seat.dismissRefusal(error) },
        introduced: () => { seat.introduced() },
      }
    }

    const composerSeatInjected = (sessionId: SessionId): AgentPresetComposerSeatInjected => {
      const seat = seatInjected(sessionId)
      return {
        ...seat,
        hooks: { ...seat.hooks, composerNoticeDismissed, composerNoticeYielded },
        dismissComposerNotice: () => { composerNoticeDismissed.set(true) },
        yieldComposerNotice: () => {
          const yielded = composerNoticeYielded.getSnapshot()
          if (!yielded.includes(sessionId)) composerNoticeYielded.set([...yielded, sessionId])
        },
      }
    }

    const labelInjected = (): AgentPresetLabelInjected => ({
      hooks: { agentPresets: controller.store },
      load: () => controller.ensureLoaded(),
    })

    const startAgentDraft = (prompt: string): void => {
      const listed = mainBlank()?.projectionValues?.agentPreset
      if (typeof listed !== 'string' || listed === 'ptc') mainBlankSeat()?.stage('ptc', true)
      scope.uiWorkspace.startSession(undefined, { agentPreset: 'ptc', prompt, whenDraftExists: 'append' })
    }

    scope.effect(() => {
      const run = (prompt: string): void => { startAgentDraft(prompt) }
      modeDraftFlow = run
      section.setCreatorAvailable(true)
      return () => {
        if (modeDraftFlow === run) {
          modeDraftFlow = undefined
          section.setCreatorAvailable(false)
        }
      }
    }, 'ui-agent-preset: mode draft flow')

    // Cross-package slots wait on each declaration (and its rebuild epoch), never on service readiness alone.
    scope.slots.inject('conversation.hero.agentPreset', () => scope.slots.register({
      name: 'conversation.hero.agentPreset',
      locale: 'settings.agentPreset',
      inject: seatInjected,
    }, AgentPresetSeat))
    scope.slots.inject('conversation.input.left', () => scope.slots.register({
      name: 'conversation.input.left',
      id: 'agent-preset',
      locale: 'settings.agentPreset',
      inject: composerSeatInjected,
    }, AgentPresetComposerSeat))
    scope.slots.inject('conversation.session.header.actions', () => scope.slots.register({
      name: 'conversation.session.header.actions',
      id: 'agent-preset',
      // Static session context occupies the header's leading negative-order band.
      order: -10,
      locale: 'settings.agentPreset',
      inject: labelInjected,
    }, AgentPresetLabel))

    scope.slots.inject('plugins.add.actions', () => scope.slots.register({
      name: 'plugins.add.actions',
      id: 'create-plugin',
      locale: 'settings.agentPreset',
      inject: () => ({
        hooks: { agentPresets: controller.store },
        load: () => controller.ensureLoaded(),
        startPluginDraft,
      }),
    }, CreatePluginMenuItem))
  })

  /** Capture the exact blank Session one Settings action may update. */
  const captureBlankSessionSync = (): ((id: string) => Promise<string | undefined>) => {
    const list = ctx.sessions.list.getSnapshot()
    let mainId = ctx.sessions.mainSessionId?.getSnapshot()
    if (ctx.sessions.mainSessionId === undefined) {
      mainId = Array.isArray(list.ids)
        ? list.ids.find(id => (list.byId[id]?.retainedBy.mainView ?? 0) > 0)
        : Object.values(list.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
    }
    const candidate = mainId === undefined ? undefined : list.byId[mainId]
    const summary = candidate !== undefined && candidate.blank && !candidate.presentation?.owner
      ? candidate
      : undefined
    const binding = summary === undefined ? undefined : ctx.sessions.binding(summary.id)
    const seat = binding === undefined ? undefined : seatFor(binding)
    const sessionId = seat?.blankSessionId()
    return async (id: string) => {
      if (seat === undefined || sessionId === undefined || binding === undefined
        || seats.get(binding) !== seat) return undefined
      return await seat.syncBlankSession(sessionId, id)
    }
  }

  const sectionInjected = (): AgentPresetSectionInjected => ({
    hooks: { agentPresetSection: section.store, presetSettings },
    load: () => section.load(),
    view: (id: string) => section.view(id),
    closeView: () => { section.closeView() },
    startModeDraft,
    setChat: async (enabled) => {
      const resetBlank = !enabled && mainBlank()?.projectionValues?.agentPreset === 'chat'
      await section.setChat(enabled, resetBlank ? captureBlankSessionSync() : undefined)
    },
    setLegacy: async (enabled) => {
      const current = mainBlank()?.projectionValues?.agentPreset
      const resetBlank = !enabled && typeof current === 'string' && section.store.getSnapshot().legacyIds?.includes(current)
      await section.setLegacy(enabled, resetBlank ? captureBlankSessionSync() : undefined)
    },
    makeDefault: (id: string) => section.makeDefault(id, captureBlankSessionSync()),
  })

  // Ordered after Models: choosing a model is routine, and composing an
  // agent is the deployment-shaping act behind it.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'agent-presets',
    order: 20,
    label: () => ctx.locale.bind('settings.agentPreset')('nav'),
    locale: 'settings.agentPreset',
    inject: sectionInjected,
  }, AgentPresetSection))
}
