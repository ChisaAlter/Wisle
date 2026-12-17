/** Desktop-owned marketplace settings section (id `market`). */

import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { desktopShell, hasMarketApi } from './desktop-shell.ts'
import { MarketSection, type MarketSectionInjected } from './MarketSection.tsx'
import {
  PluginDetailActions,
  PluginDetailBadges,
  PluginDetailSection,
  type PluginDesktopDetailInjected,
} from './PluginDesktopDetail.tsx'
import { en, zh, type MarketLocaleKey } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'

export type { MarketSectionInjected, MarketSectionProps } from './MarketSection.tsx'
export type { PluginDesktopDetailInjected } from './PluginDesktopDetail.tsx'
export { PluginDetailActions, PluginDetailBadges, PluginDetailSection } from './PluginDesktopDetail.tsx'
export type { MarketLocaleKey } from './locales.ts'
export type {
  DesktopCompatibilityStatus,
  InstalledPlugin,
  MarketCatalog,
  MarketCategory,
  MarketItem,
  MarketplaceUpdateStatus,
  MarketplaceUpdatesPayload,
  PluginCapabilityInfo,
  PluginOpResult,
  PluginProgress,
} from './desktop-shell.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Marketplace section copy. */
    'settings.market': MarketLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'settings.market'

/** Services required by the Settings registration. */
export const inject = ['slots', 'locale']

/**
 * Contribute the marketplace section only when the desktop shell exposes the
 * curated catalog/install APIs. In a plain browser (`dsh web` without the
 * desktop preload) nothing registers.
 * @param ctx - client context with slots and locale.
 * @returns nothing; slot registration is an effect when the desktop API is present.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-settings-market: dictionaries')

  const shell = desktopShell()
  if (!hasMarketApi(shell)) return

  const t = ctx.locale.bind(NS)
  const activeLocale = (): string => ctx.locale.getLocale().active
  const injected = (): MarketSectionInjected => ({
    getDetails: (id, options) => shell.getMarketplaceDetails(id, options),
    getMarketState: () => shell.getMarketplaceState(),
    setFavorite: (id, favorite) => shell.setMarketplaceFavorite(id, favorite),
    updateMany: ids => shell.updateMarketplacePlugins(ids),
    listCatalog: async options => shell.listMarketplace({ ...options, locale: activeLocale() }),
    listInstalled: async () => {
      const payload = await shell.listInstalledPlugins()
      if (payload.ok !== true) throw new Error(t('installedReadFailed'))
      return payload.plugins ?? []
    },
    checkUpdates: options => shell.checkMarketplaceUpdates(options),
    install: (id, options) => shell.installMarketplacePlugin(id, options),
    update: (id, options) => shell.updateMarketplacePlugin(id, options),
    uninstall: name => shell.uninstallPlugin(name),
    onProgress: listener => shell.onPluginProgress(listener),
    ...(shell.reloadHarness ? { reloadHarness: () => shell.reloadHarness!() } : {}),
    ...(shell.reloadPlugin ? { reloadPlugin: (pluginId: string) => shell.reloadPlugin!(pluginId) } : {}),
    ...(shell.pickLocalPluginDir ? { pickLocalPluginDir: () => shell.pickLocalPluginDir!() } : {}),
    ...(shell.sideloadLocalPlugin ? { sideloadLocalPlugin: (dirPath: string, options?: { grantedCapabilities?: string[] }) => shell.sideloadLocalPlugin!(dirPath, options) } : {}),
    ...(shell.getConfig ? { getDeveloperMode: async () => Boolean((await shell.getConfig!())?.developerMode) } : {}),
    ...(shell.saveConfig ? { setDeveloperMode: (enabled: boolean) => shell.saveConfig!({ developerMode: enabled }) } : {}),
    ...(typeof shell.inspectWorkspaceBundle === 'function'
      ? { inspectWorkspaceBundle: options => shell.inspectWorkspaceBundle!(options) }
      : {}),
    ...(typeof shell.applyWorkspaceBundle === 'function'
      ? { applyWorkspaceBundle: options => shell.applyWorkspaceBundle!(options) }
      : {}),
    ...(typeof shell.exportWorkspaceBundle === 'function'
      ? { exportWorkspaceBundle: options => shell.exportWorkspaceBundle!(options) }
      : {}),
    ...(typeof shell.scanIdeImport === 'function'
      ? { scanIdeImport: options => shell.scanIdeImport!(options) }
      : {}),
    ...(typeof shell.applyIdeImport === 'function'
      ? { applyIdeImport: options => shell.applyIdeImport!(options) }
      : {}),
  })

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'market',
    order: 17,
    label: () => t('nav'),
    locale: NS,
    inject: injected,
  }, MarketSection))

  if (shell.getPluginCapabilities && shell.setPluginCapability && shell.reloadPlugin && shell.reloadHarness) {
    const detailInjected = (): PluginDesktopDetailInjected => ({
      getPluginCapabilities: pluginId => shell.getPluginCapabilities!(pluginId),
      setPluginCapability: (pluginId, capability, granted) => shell.setPluginCapability!(pluginId, capability, granted),
      reloadPlugin: pluginId => shell.reloadPlugin!(pluginId),
      reloadHarness: () => shell.reloadHarness!(),
    })

    ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
      name: 'plugins.detail.actions',
      id: 'market.desktop-reload',
      order: 10,
      locale: NS,
      inject: detailInjected,
    }, PluginDetailActions))

    ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
      name: 'plugins.detail.badge',
      id: 'market.desktop-badges',
      order: 10,
      locale: NS,
      inject: detailInjected,
    }, PluginDetailBadges))

    ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
      name: 'plugins.detail.section',
      id: 'market.desktop-capabilities',
      order: 20,
      locale: NS,
      inject: detailInjected,
    }, PluginDetailSection))
  }
}
