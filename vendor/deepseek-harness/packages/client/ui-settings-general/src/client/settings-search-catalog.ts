/**
 * Static settings search metadata catalog.
 *
 * Replaces hidden full-DOM mounting of all ~20 settings pages during search
 * (which spiked +5,110 DOM nodes and attached a subtree MutationObserver).
 * Every entry references registered locale namespace/key pairs so the search
 * index resolves natively in all 8+ active locales with zero cross-feature
 * runtime imports and zero hardcoded natural-language copy.
 */
import { canPersistCloseBehavior, desktopShell, type DesktopShell } from './desktop-shell.ts'
import { currentVersionText } from './current-version.ts'
import type { SearchEntry } from './settings-search.ts'

/** One statically declared searchable setting mapped to its locale keys. */
export interface StaticSettingMeta {
  readonly sectionId: string
  readonly ns: string
  readonly titleKey: string
  readonly descKey?: string
  /** Match the row's registration or render condition without invoking its host APIs. */
  readonly available?: (shell: DesktopShell | null, hasChannels: boolean) => boolean
  readonly extraKeys?: readonly { readonly ns: string; readonly key: string }[]
}

/** Static metadata for every built-in desktop and web settings section. */
export const STATIC_SETTINGS_CATALOG: readonly StaticSettingMeta[] = [
  // General
  { sectionId: 'general', ns: 'settings.locale', titleKey: 'language.title' },
  { sectionId: 'general', ns: 'settings', titleKey: 'general.currentVersion' },
  { sectionId: 'general', ns: 'settings', titleKey: 'developerTools.title', descKey: 'developerTools.description' },
  { sectionId: 'general', ns: 'shortcuts', titleKey: 'settings', descKey: 'description' },
  { sectionId: 'general', ns: 'chat', titleKey: 'settings.performance.title', descKey: 'settings.performance.description' },
  { sectionId: 'general', ns: 'actionCards', titleKey: 'settings.title', descKey: 'settings.description' },
  { sectionId: 'general', ns: 'settings', titleKey: 'closeBehavior.title', descKey: 'closeBehavior.description', available: canPersistCloseBehavior },
  { sectionId: 'general', ns: 'settings', titleKey: 'autoStartDesktop.title', descKey: 'autoStartDesktop.description', available: canPersistCloseBehavior },
  { sectionId: 'general', ns: 'settings', titleKey: 'approvalPopup.title', descKey: 'approvalPopup.description', available: canPersistCloseBehavior },
  { sectionId: 'general', ns: 'settings', titleKey: 'desktop.channel.title', descKey: 'desktop.channel.description', available: (_, hasChannels) => hasChannels },
  { sectionId: 'general', ns: 'settings', titleKey: 'harnessRestart.title', descKey: 'harnessRestart.description', available: canPersistCloseBehavior },
  { sectionId: 'general', ns: 'settings.sessionLog', titleKey: 'title', descKey: 'description' },

  // Appearance (aligned 1:1 with real controls rendered by AppearanceSection & companion rows)
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'minimal.title', descKey: 'minimal.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'minimal.suggestions' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'scheme.title', descKey: 'scheme.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'library.title', descKey: 'library.create' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.title' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.interface', descKey: 'type.interfaceHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.size' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.code', descKey: 'type.codeHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.sizeCode' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.composer', descKey: 'type.composerHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.terminal', descKey: 'type.terminalHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'type.sizeTerminal' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.title', descKey: 'glass.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.terminal', descKey: 'glass.terminalHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.transparent', descKey: 'glass.transparentHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.windowMaterial', descKey: 'glass.windowMaterialHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.windowMaterial.acrylic', descKey: 'glass.windowAcrylicHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.windowMaterial.crystal', descKey: 'glass.windowCrystalHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'glass.sidebarMask', descKey: 'glass.sidebarMaskHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'wallpaper.title', descKey: 'wallpaper.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'wallpaper.skin', descKey: 'wallpaper.skinHint' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'wallpaper.blur' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'wallpaper.pixelate' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'effect.title', descKey: 'effect.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'effect.gradient', descKey: 'effect.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'cursorFx.title', descKey: 'cursorFx.description' },
  { sectionId: 'appearance', ns: 'settings.theme', titleKey: 'metallicPaint.title', descKey: 'metallicPaint.description' },
  { sectionId: 'appearance', ns: 'conversation', titleKey: 'settings.beam.title', descKey: 'settings.beam.description' },
  { sectionId: 'appearance', ns: 'conversation', titleKey: 'settings.typingFx.title', descKey: 'settings.typingFx.description' },

  // Interface
  { sectionId: 'interface', ns: 'conversation', titleKey: 'settings.viewTabs.title', descKey: 'settings.viewTabs.description' },
  { sectionId: 'interface', ns: 'conversation', titleKey: 'settings.resize.title', descKey: 'settings.resize.description' },
  { sectionId: 'interface', ns: 'conversation', titleKey: 'settings.statsLine.title', descKey: 'settings.statsLine.description' },
  { sectionId: 'interface', ns: 'git', titleKey: 'settings.titlebarGit.title', descKey: 'settings.titlebarGit.description' },
  { sectionId: 'interface', ns: 'titlebar', titleKey: 'settings.terminalToggle.title', descKey: 'settings.terminalToggle.description' },
  { sectionId: 'interface', ns: 'titlebar', titleKey: 'settings.surfacesToggle.title', descKey: 'settings.surfacesToggle.description' },
  { sectionId: 'interface', ns: 'workspace', titleKey: 'settings.showArchived.title', descKey: 'settings.showArchived.description' },
  { sectionId: 'interface', ns: 'workspace', titleKey: 'defaultWorkspace.title' },

  // Conversation
  { sectionId: 'conversation', ns: 'settings.permission', titleKey: 'title', descKey: 'description' },
  { sectionId: 'conversation', ns: 'conversation', titleKey: 'settings.enter.title', descKey: 'settings.enter.description' },
  { sectionId: 'conversation', ns: 'conversation', titleKey: 'settings.customInstructions.title', descKey: 'settings.customInstructions.description' },
  { sectionId: 'conversation', ns: 'conversation', titleKey: 'settings.nextPrompt.label', descKey: 'settings.nextPrompt.hint' },
  { sectionId: 'conversation', ns: 'visual-replies', titleKey: 'settings.title', descKey: 'settings.description' },
  { sectionId: 'conversation', ns: 'chat', titleKey: 'settings.transcript.title', descKey: 'settings.transcript.description' },
  { sectionId: 'conversation', ns: 'chat', titleKey: 'settings.collapse.title', descKey: 'settings.collapse.description' },
  { sectionId: 'conversation', ns: 'chat', titleKey: 'settings.foldedReplies.title', descKey: 'settings.foldedReplies.description' },
  { sectionId: 'conversation', ns: 'chat', titleKey: 'settings.links.title', descKey: 'settings.links.description' },

  // Models, Account & Agent
  { sectionId: 'models', ns: 'settings.models', titleKey: 'title', descKey: 'intro' },
  { sectionId: 'models', ns: 'settings.models', titleKey: 'sectionAccounts' },
  { sectionId: 'models', ns: 'settings.models', titleKey: 'sectionProviders' },
  { sectionId: 'models', ns: 'settings.models', titleKey: 'sectionRouting' },
  { sectionId: 'models', ns: 'settings.models', titleKey: 'visionModel', descKey: 'visionModelHint' },
  { sectionId: 'models', ns: 'settings.models', titleKey: 'oauthChatGptSubscription', descKey: 'oauthChatGptHint' },
  { sectionId: 'models', ns: 'settings.models', titleKey: 'add' },
  { sectionId: 'models', ns: 'settings.account', titleKey: 'deepSeekAccountTitle', descKey: 'deepSeekAccountSearchBillingHint' },
  { sectionId: 'account', ns: 'settings.account', titleKey: 'accountInfo', descKey: 'settingsSignedOutDescription' },
  { sectionId: 'agent-presets', ns: 'settings.agentPreset', titleKey: 'nav', descKey: 'sectionIntro' },
  { sectionId: 'skills', ns: 'settings.skills', titleKey: 'title', descKey: 'intro' },
  { sectionId: 'skills', ns: 'settings.skills', titleKey: 'hubTitle', descKey: 'hubIntro' },
  { sectionId: 'mcp', ns: 'settings.mcp', titleKey: 'title', descKey: 'intro' },
  { sectionId: 'mcp', ns: 'settings.mcp', titleKey: 'add', descKey: 'editorDescription' },
  { sectionId: 'plugins', ns: 'pluginManager', titleKey: 'settingsEntry', descKey: 'intro' },
  { sectionId: 'plugins', ns: 'pluginManager', titleKey: 'infoLabel', descKey: 'intro' },
  { sectionId: 'market', ns: 'settings.market', titleKey: 'tabFavorites', descKey: 'details' },

  // Remote, Pet, Features, Usage, About
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'title', descKey: 'intro' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'gatewayTab', descKey: 'modeHintInfo' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'channelsTab', descKey: 'intro' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'enable', descKey: 'modeHintInfo' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'mode', descKey: 'modeHintInfo' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'port', descKey: 'portHintInfo' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'relayUrl', descKey: 'relayUrlHintInfo' },
  { sectionId: 'remote', ns: 'settings.remote', titleKey: 'iceServers', descKey: 'iceServersShortHintInfo' },
  { sectionId: 'remote-connection', ns: 'remoteConnection', titleKey: 'title', descKey: 'addressDescription' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.enabled', descKey: 'pet.enabledDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.scaleOpacity', descKey: 'pet.intro' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.personality', descKey: 'pet.personalityDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.activity', descKey: 'pet.activityDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.autonomy', descKey: 'pet.autonomyDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.selfTalk' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.wander' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.dragMode', descKey: 'pet.dragModeDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.powerSave', descKey: 'pet.powerSaveDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.clickSound' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.chat', descKey: 'pet.chatDesc' },
  { sectionId: 'pet', ns: 'settings', titleKey: 'pet.lookModel', descKey: 'pet.lookModelDesc' },
  { sectionId: 'features', ns: 'settings', titleKey: 'remoteWorkspace.title', descKey: 'remoteWorkspace.description' },
  { sectionId: 'features', ns: 'settings', titleKey: 'dshIm.title', descKey: 'dshIm.description' },
  { sectionId: 'features', ns: 'settings', titleKey: 'acpAgents.title', descKey: 'acpAgents.description' },
  { sectionId: 'features', ns: 'settings', titleKey: 'pet.whaleAssistant', descKey: 'pet.whaleAssistantDesc' },
  { sectionId: 'usage-stats', ns: 'conversation', titleKey: 'settings.sessionCost.title', descKey: 'settings.sessionCost.description' },
  { sectionId: 'usage-stats', ns: 'conversation', titleKey: 'settings.peakValley.title', descKey: 'settings.peakValley.description' },
  { sectionId: 'about', ns: 'settings', titleKey: 'about.checkUpdate', descKey: 'about.intro', available: shell => shell !== null },
  { sectionId: 'about', ns: 'settings', titleKey: 'about.route', available: shell => Boolean(shell?.saveConfig && !shell.updateCenter) },
  { sectionId: 'about', ns: 'settings', titleKey: 'about.homeTitle', descKey: 'about.openHome', available: shell => Boolean(shell?.openDshHome) },
  { sectionId: 'about', ns: 'settings', titleKey: 'about.credTitle', available: shell => Boolean(shell?.getConfig) },
  { sectionId: 'about', ns: 'settings', titleKey: 'about.releases' },
  { sectionId: 'about', ns: 'settings', titleKey: 'about.harness' },
]

/** Locale lookup function returning undefined when a namespace or key is unregistered. */
export type StaticLocaleLookup = (ns: string, key: string) => string | undefined

/**
 * Resolve static settings metadata entries for the currently registered sections.
 * Deduplicates by `(sectionId, title)` and skips unregistered feature dictionaries.
 * @param sectionIds - section ids registered in the active settings shell.
 * @param lookup - locale resolver returning undefined for missing keys.
 * @param hasChannels - whether the desktop update channel row is registered.
 * @returns resolved searchable entries in catalog order.
 */
export function resolveStaticSearchEntries(
  sectionIds: ReadonlySet<string>,
  lookup: StaticLocaleLookup,
  hasChannels = false,
): SearchEntry[] {
  const shell = desktopShell()
  const seen = new Set<string>()
  const entries: SearchEntry[] = []
  for (const item of STATIC_SETTINGS_CATALOG) {
    if (!sectionIds.has(item.sectionId) || item.available?.(shell, hasChannels) === false) continue
    const translated = lookup(item.ns, item.titleKey)?.trim()
    if (!translated) continue
    let title = translated
    let desc = item.descKey === undefined ? '' : (lookup(item.ns, item.descKey)?.trim() ?? '')
    if (item.titleKey === 'general.currentVersion') {
      const text = currentVersionText(version => translated.replace('{version}', version))
      if (text === undefined) continue
      title = text.label
      desc = text.version ?? ''
    }
    const dedupeKey = `${item.sectionId}:${title}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    entries.push({ sectionId: item.sectionId, title, desc })
  }
  return entries
}
