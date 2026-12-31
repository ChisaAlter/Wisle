/** Profile preferences for the mode picker and Session modes settings. */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import z from '@deepseek-ai/schemastery'
import { observeChatUse } from './chat-use.ts'

/** Live preferences for the active profile. */
export interface Config {
  /** When unset, opening an imported conversation or using Chat enables the mode. */
  chatEnabled: Volatile<boolean | undefined>
}

/** Chat stays hidden until first use or an explicit choice. */
export const Config = z.object({
  chatEnabled: z.boolean().volatile(),
})

/**
 * Remember first use without delaying the Session. Another use can retry a failed write.
 * @param ctx Host context for the settings entry and lifecycle listeners.
 * @param config Active profile preferences.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings'], (scope) => {
    scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber))
    const entry = ctx.fiber.entry?.options.id
    if (entry === undefined) return
    let saving = false
    let disposed = false
    scope.effect(() => () => { disposed = true }, 'ui-agent-preset: chat preference observer')
    /**
     * @param kind Chat candidate to verify against built-in declarations, or an imported Session.
     */
    const reveal = async (kind: 'chat' | 'imported'): Promise<void> => {
      if (saving || config.chatEnabled.get() !== undefined) return
      const revision = scope.settings.describe().find(row => row.ns === entry)?.revision
      if (revision === undefined) return
      saving = true
      try {
        if (kind === 'chat') {
          const registry = ctx.get('agentPresets')
          if (registry === undefined) return
          const rows = await registry.list()
          const builtIn = rows.find(row => row.id === 'chat')
          if (builtIn === undefined || builtIn.name !== undefined) return
        }
        if (disposed || config.chatEnabled.get() !== undefined) return
        await scope.settings.update(entry, { chatEnabled: true }, revision)
      } catch (error) {
        if (!disposed) ctx.logger.warn('Could not save Chat mode. Check Session modes in Settings.', error)
      } finally { saving = false }
    }
    observeChatUse(scope, (kind) => { void reveal(kind) })
  })
}
