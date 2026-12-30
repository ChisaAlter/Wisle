import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
/** Registers the target-neutral Conversation assembly, shell, input, and docks. */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
import type { ConversationConfig } from '../types.ts'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { IconPaperclipOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { resolveSlotLabel, type HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { LayoutChromeSnapshot, ShellModeSnapshot } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only service and declaration merges used by this assembly.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ShortcutCommandId, ShortcutFixedCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { UiConversation } from './conversation/assembly.ts'
import { UserText, PlainUserText, SessionReference } from './user-text/UserText.tsx'
import { sessionReferenceRule } from './user-text/session-reference-rule.ts'
import { collapseWhitespaceRule, trimWhitespaceRule } from './user-text/whitespace-rules.ts'
import type { ConversationFocus, ConversationFocusKind, ViewTab } from './contract/views.ts'
import { inputBarChildren } from './contract/slots.ts'
import type {
  ComposerBarInjected, ConversationHeaderInjected, ConversationInjected, ConversationSessionHeaderInjected,
  ConversationShellInjected, ConversationSessionInjected, DraftFileUploads, UserTextInjected,
} from './contract/slots.ts'
import type { InputNotice } from './contract/input.ts'
import type { ReferenceInsert } from './contract/draft-editor.ts'
import { createConversationStore, readConversationViewPreference } from './stores.ts'
import { formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import { ConversationController, UnsupportedImageMediaTypeError, isImageMediaType } from './service.ts'
import type { IConversation } from './service.ts'
import { ComposerBlockRegistry } from './input/blocks.ts'
import type { ComposerBlock } from './contract/composer-blocks.ts'
import { ComposerModelCatalogRegistry, ComposerModelFactRegistry } from './input/model-facts.ts'
import { InputHub } from './input/hub.ts'
import { createComposerFileIntake } from './input/file-intake.ts'
import { ConversationDrafts } from './input/drafts.ts'
import { ComposerSubmissionPolicy } from './input/submission-policy.ts'
import { queueDockEntry } from './queue/QueueDock.tsx'
import { EnterBehaviorRow } from './settings/EnterBehaviorRow.tsx'
import type { EnterBehaviorRowInjected } from './settings/EnterBehaviorRow.tsx'
import { CustomInstructionsRow } from './settings/CustomInstructionsRow.tsx'
import type { CustomInstructionsRowInjected } from './settings/CustomInstructionsRow.tsx'
import { BeamRow } from './settings/BeamRow.tsx'
import type { BeamRowInjected } from './settings/BeamRow.tsx'
import { ResizeRow } from './settings/ResizeRow.tsx'
import type { ResizeRowInjected } from './settings/ResizeRow.tsx'
import { StatsLineRow } from './settings/StatsLineRow.tsx'
import type { StatsLineRowInjected } from './settings/StatsLineRow.tsx'
import { NextPromptRow } from './settings/NextPromptRow.tsx'
import type { NextPromptModelOption, NextPromptRowInjected } from './settings/NextPromptRow.tsx'
import { PeakValleySettingsRow } from './settings/PeakValleyRow.tsx'
import type { PeakValleySettingsRowInjected } from './settings/PeakValleyRow.tsx'
import { CostSettingsRow } from './settings/CostSettingsRow.tsx'
import type { CostSettingsRowInjected } from './settings/CostSettingsRow.tsx'
import { ViewTabsRow } from './settings/ViewTabsRow.tsx'
import type { ViewTabsRowInjected } from './settings/ViewTabsRow.tsx'
import { TypingFxRow } from './settings/TypingFxRow.tsx'
import type { TypingFxRowInjected } from './settings/TypingFxRow.tsx'
import { PeakValleyRow, type PeakValleyRowInjected } from './chat/PeakValleyRow.tsx'
import { ConversationRoot } from './skeleton/ConversationRoot.tsx'
import { ConversationContent, ConversationSurfaceScopeBridge } from './skeleton/ConversationContent.tsx'
import { ConversationPanel } from './skeleton/ConversationPanel.tsx'
import { ConversationHeader } from './skeleton/ConversationHeader.tsx'
import { ConversationSession, ConversationSessionHeader } from './skeleton/ConversationSession.tsx'
import { InputBar } from './skeleton/InputBar.tsx'
import { todoDockEntry } from './skeleton/TodoPanel.tsx'
import type {
  ConversationStoreInstance, SurfaceComposerSessionFace, SurfaceSessionResolver, SurfaceSessionSources,
} from './skeleton/surface-session.ts'
import { installStopShortcut } from './stop-shortcut.ts'
import { TRAJECTORY_VIEW_ID, resolveActiveView } from './view-selection.ts'
import { createViewPins } from './view-pins.ts'
import { en, ja, es, fr, de, ru, pt, NS, zh, type ConversationKey } from './locales.ts'
import {
  CONVERSATION_SETTINGS_NAMESPACE, type ConversationSettings,
} from '../submission-settings.ts'
import {
  NEXT_PROMPT_ENDPOINT, nextPromptResultSchema, type NextPromptRequest,
} from '../next-prompt-contract.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Conversation shell, composer, queue, and dock copy. */
    conversation: ConversationKey
  }
}

const FALLBACK_SHELL_MODE: ShellModeSnapshot = {
  mode: 'classic',
  capable: false,
  desktopTabs: false,
}

const DEFAULT_LAYOUT_CHROME_SNAPSHOT: LayoutChromeSnapshot = {
  rightbarShown: false,
  terminalDrawerOpen: false,
}

const FALLBACK_SHELL_MODE_OBSERVABLE: HostObservable<ShellModeSnapshot> = {
  getSnapshot: () => FALLBACK_SHELL_MODE,
  subscribe: () => () => {},
}

const FALLBACK_LAYOUT_CHROME_OBSERVABLE: HostObservable<LayoutChromeSnapshot> = {
  getSnapshot: () => DEFAULT_LAYOUT_CHROME_SNAPSHOT,
  subscribe: () => () => {},
}

/**
 * Services required by the Conversation plugin. `uiSession.sessionStatus` provides the `useSessionStatus` hook the
 * Conversation shell renders with, and `uiResponsive` provides the input bar's `useMobile`, so the plugin unloads and
 * reloads with them.
 */
export const inject = [
  'slots', 'sessions', 'fileUpload', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace', 'locale', 'configForms', 'connection',
  'uiResponsive',
]


// Stable no-session sources keep the renderer's observable-hook cache and
// hook order unchanged across current-Session transitions.
const ABSENT_NOTICES = {
  getSnapshot: (): InputNotice | null => null,
  subscribe: () => () => {},
}
const ABSENT_BLOCK = {
  getSnapshot: (): ComposerBlock | undefined => undefined,
  subscribe: () => () => {},
}
const EMPTY_LEXICON: ReadonlyMap<'/' | '@', readonly string[]> = new Map()
const ABSENT_LEXICON = {
  getSnapshot: () => EMPTY_LEXICON,
  subscribe: () => () => {},
}
const ABSENT_MENU_LAUNCHER = {
  getSnapshot: (): string | null => null,
  subscribe: () => () => {},
}
const EMPTY_FILE_UPLOADS: DraftFileUploads = {}
const ABSENT_FILE_UPLOADS = {
  getSnapshot: () => EMPTY_FILE_UPLOADS,
  subscribe: () => () => {},
}
const ABSENT_FILE_UPLOAD_LIMIT = {
  getSnapshot: (): number | undefined => undefined,
  subscribe: () => () => {},
}

/**
 * Browser-shell bridge reporting the harness-host path of a picked file. The
 * Desktop preload exposes it on the application document; a served Web page
 * has none, so every non-image file uploads there.
 */
interface HostPathBridge {
  /** Absolute harness-host path of one picked file, or empty when the shell has none for it. */
  pathFor(file: File): string
}

/** The shell-installed bridge, when this document runs inside the Desktop application. */
function hostPathBridge(): HostPathBridge | undefined {
  return (globalThis as { __DSH_HOST_PATHS__?: HostPathBridge }).__DSH_HOST_PATHS__
}

interface WorkspaceNavigation {
  openSession(sessionId: SessionId, beforeOpen?: (sessionId: SessionId) => void): void
  openWorkspace(
    workspaceId: Parameters<ConversationShellInjected['openWorkspace']>[0],
    beforeOpen: (sessionId: SessionId) => void,
  ): Promise<void>
  openNoDirectory(beforeOpen: (sessionId: SessionId) => void): Promise<void>
}

/** Action registration used by the composer without importing its command-UI consumer. */
interface FileCommandRegistry {
  register(contribution: {
    name: string
    label(): string
    icon: typeof IconPaperclipOutlineRegular
    available(session: { sessionId: SessionId }): boolean
    ui: { kind: 'action'; run(session: { sessionId: SessionId }): void }
  }): () => void
}

/** Model entry shape returned by the Host's session.modelCatalog remote. */
interface NextPromptCatalogModel {
  readonly id: string
  readonly name?: string
  readonly contextManagement?: string
}

/** Provider group shape returned by the Host's session.modelCatalog remote. */
interface NextPromptCatalogGroup {
  readonly id: string
  readonly name?: string
  readonly models: readonly NextPromptCatalogModel[]
}

/**
 * Flatten Host catalog groups into selectable next-prompt routes, excluding
 * provider-managed ACP models that cannot run auxiliary completions.
 */
function flattenNextPromptModels(groups: readonly NextPromptCatalogGroup[]): NextPromptModelOption[] {
  return groups.flatMap(group => group.models
    .filter(model => model.contextManagement !== 'provider' && !group.id.startsWith('acp:'))
    .map(model => ({
      provider: group.id,
      providerName: group.name !== undefined && group.name.trim() !== '' ? group.name : group.id,
      model: model.id,
      modelName: model.name !== undefined && model.name.trim() !== '' ? model.name : model.id,
    })))
}

/** Resolve the session-scoped Conversation action face, failing loud. */
function scopedConversation(sessions: ISessions, id: SessionId): IConversation {
  const scoped = sessions.scope(id)
  if (scoped === undefined) throw new Error(`ui-conversation: session "${id}" resolved no scope`)
  const conversation = scoped.get('conversation')
  if (conversation === undefined) {
    throw new Error('ui-conversation: conversation service unavailable through the session scope')
  }
  return conversation
}

/** Resolve package-internal attachment operations from the public service. */
function concreteConversation(ctx: Context): ConversationController {
  const conversation = ctx.get('conversation') as ConversationController | undefined
  if (conversation === undefined) throw new Error('ui-conversation: conversation service unavailable')
  return conversation
}

/**
 * Mount the Conversation core and target-neutral presentation.
 * @param ctx - Client root context.
 * @param config - Host-synced live configuration.
 */
export function apply(ctx: Context, config?: SyncedConfig<ConversationConfig>): void {
  const sessions = ctx.sessions
  const slots = ctx.slots
  const fileUploadLimit = config?.maxConcurrentFileUploads ?? ABSENT_FILE_UPLOAD_LIMIT
  const workspaceNavigation = ctx.get('uiWorkspace') as WorkspaceNavigation
  const uiConversation = new UiConversation(ctx, sessions)
  uiConversation.userText.register(sessionReferenceRule)
  uiConversation.userText.register(collapseWhitespaceRule)
  uiConversation.userText.register(trimWhitespaceRule)
  slots.registerFactory({
    name: 'conversation.user.text',
    scope: 'session',
    inline: true,
    children: {
      'conversation.user.text.node': { kind: 'keyed', scope: 'session', inline: true },
    },
    inject: (): UserTextInjected => ({
      hooks: {
        userTextRevision: {
          getSnapshot: () => uiConversation.userText.getSnapshot(),
          subscribe: listener => uiConversation.userText.subscribe(listener),
        },
      },
      createUserTextEvaluator: () => uiConversation.userText.createEvaluator(),
      reportTransformFailure: (error) => { console.error('[ui-conversation] user-text transformation failed:', error) },
    }),
  }, UserText)
  slots.inject('conversation.user.text.node', function* () {
    yield slots.register({ name: 'conversation.user.text.node', key: 'text', priority: 100 }, PlainUserText)
    yield slots.register({ name: 'conversation.user.text.node', key: 'session', priority: 100 }, SessionReference)
  })

  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-conversation: dictionaries')
  const t = ctx.locale.bind(NS)
  const conversationStore = createConversationStore()
  const sessionStores = new Map<SessionId, ConversationStoreInstance>()
  const storeForSession = (sessionId: SessionId): ConversationStoreInstance => {
    let instance = sessionStores.get(sessionId)
    if (instance === undefined) {
      instance = conversationStore.create(sessionId)
      sessionStores.set(sessionId, instance)
    }
    return instance
  }
  const submissionPolicy = new ComposerSubmissionPolicy(
    ctx.configForms.get<ConversationSettings>(CONVERSATION_SETTINGS_NAMESPACE),
  )

  ctx.effect(() => () => { submissionPolicy.dispose() })

  ctx.slots.inject('settings.conversation.item', () => ctx.slots.register({
    name: 'settings.conversation.item',
    id: 'composer-enter',
    order: 10,
    locale: NS,
    inject: (): EnterBehaviorRowInjected => ({
      hooks: { busyEnter: submissionPolicy.busyEnter },
      setBusyEnter: (behavior) => { submissionPolicy.setBusyEnter(behavior) },
    }),
  }, EnterBehaviorRow))

  ctx.slots.inject('settings.conversation.item', () => ctx.slots.register({
    name: 'settings.conversation.item',
    id: 'custom-instructions',
    order: 60,
    locale: NS,
    inject: (): CustomInstructionsRowInjected => ({
      hooks: {
        customInstructions: submissionPolicy.customInstructions,
        writable: submissionPolicy.writable,
      },
      setCustomInstructions: (text) => { submissionPolicy.setCustomInstructions(text) },
    }),
  }, CustomInstructionsRow))

  ctx.slots.inject('settings.appearance.item', () => ctx.slots.register({
    name: 'settings.appearance.item',
    id: 'composer-beam',
    order: 20,
    locale: NS,
    inject: (): BeamRowInjected => ({
      hooks: {
        composerBeam: submissionPolicy.composerBeam,
        composerBeamStyle: submissionPolicy.composerBeamStyle,
        composerBeamPresets: submissionPolicy.composerBeamPresets,
        writable: submissionPolicy.writable,
      },
      setComposerBeam: (value) => { submissionPolicy.setComposerBeam(value) },
      saveComposerBeamConfiguration: (value, presets) =>
        submissionPolicy.setComposerBeamConfiguration(value, presets),
      setComposerBeamStyle: (value) => { submissionPolicy.setComposerBeamStyle(value) },
    }),
  }, BeamRow))

  ctx.slots.inject('settings.interface.item', () => ctx.slots.register({
    name: 'settings.interface.item',
    id: 'composer-resize',
    order: 60,
    locale: NS,
    inject: (): ResizeRowInjected => ({
      hooks: { composerResize: submissionPolicy.composerResize, writable: submissionPolicy.writable },
      setComposerResize: (value) => { submissionPolicy.setComposerResize(value) },
    }),
  }, ResizeRow))

  ctx.slots.inject('settings.interface.item', () => ctx.slots.register({
    name: 'settings.interface.item',
    id: 'stats-line',
    order: 70,
    locale: NS,
    inject: (): StatsLineRowInjected => ({
      hooks: { statsLine: submissionPolicy.statsLine, writable: submissionPolicy.writable },
      setStatsLine: (value) => { submissionPolicy.setStatsLine(value) },
    }),
  }, StatsLineRow))

  const loadNextPromptModels = async (): Promise<readonly NextPromptModelOption[]> => {
    const sessionRemote = ctx.get('remote.session') as {
      modelCatalog?: () => Promise<
        | { ok: true; value: { groups: readonly NextPromptCatalogGroup[] } }
        | { ok: false; error: { message: string } }
      >
    } | undefined
    if (sessionRemote?.modelCatalog === undefined) return []
    try {
      const response = await sessionRemote.modelCatalog()
      if (!response.ok) return []
      return flattenNextPromptModels(response.value.groups)
    } catch {
      return []
    }
  }

  ctx.slots.inject('settings.conversation.item', () => ctx.slots.register({
    name: 'settings.conversation.item',
    id: 'next-prompt',
    order: 40,
    locale: NS,
    inject: (): NextPromptRowInjected => ({
      hooks: {
        nextPrompt: submissionPolicy.nextPrompt,
        nextPromptModel: submissionPolicy.nextPromptModel,
        writable: submissionPolicy.writable,
      },
      setNextPrompt: (value) => { submissionPolicy.setNextPrompt(value) },
      setNextPromptModel: (value) => { submissionPolicy.setNextPromptModel(value) },
      loadNextPromptModels,
    }),
  }, NextPromptRow))

  ctx.slots.inject('settings.usage.item', () => ctx.slots.register({
    name: 'settings.usage.item',
    id: 'official-peak-valley',
    order: 20, // below the session-cost row
    locale: NS,
    inject: (): PeakValleySettingsRowInjected => ({
      hooks: { peakValley: submissionPolicy.officialPeakValley, writable: submissionPolicy.writable },
      setPeakValley: (value) => { submissionPolicy.setOfficialPeakValley(value) },
    }),
  }, PeakValleySettingsRow))

  // The session-cost Interface row: the switch sits directly below the
  // session-stats row and gates the whole peak/valley dock row; its price
  // panel lives beside the figure on the composer dock.
  ctx.slots.inject('settings.usage.item', () => ctx.slots.register({
    name: 'settings.usage.item',
    id: 'session-cost',
    order: 10, // above the peak/valley row
    locale: NS,
    inject: (): CostSettingsRowInjected => ({
      hooks: {
        sessionCost: submissionPolicy.sessionCost,
        writable: submissionPolicy.writable,
      },
      setSessionCost: (value) => { submissionPolicy.setSessionCost(value) },
    }),
  }, CostSettingsRow))

  ctx.slots.inject('settings.interface.item', () => ctx.slots.register({
    name: 'settings.interface.item',
    id: 'view-tabs',
    order: 80,
    locale: NS,
    inject: (): ViewTabsRowInjected => ({
      hooks: { viewTabs: submissionPolicy.viewTabs, writable: submissionPolicy.writable },
      setViewTabs: (value) => { submissionPolicy.setViewTabs(value) },
    }),
  }, ViewTabsRow))

  // The typing-effect row lives under Appearance (the section renders a
  // `settings.appearance.item` list); the preference itself stays in this
  // package's namespace like every other composer setting.
  ctx.slots.inject('settings.appearance.item', () => ctx.slots.register({
    name: 'settings.appearance.item',
    id: 'composer-typing-fx',
    order: 10,
    locale: NS,
    inject: (): TypingFxRowInjected => ({
      hooks: {
        typingFx: submissionPolicy.typingFx,
        typingFxStyle: submissionPolicy.typingFxStyle,
        typingFxPresets: submissionPolicy.typingFxPresets,
        writable: submissionPolicy.writable,
      },
      setTypingFx: (value) => { submissionPolicy.setTypingFx(value) },
      saveTypingFxConfiguration: (value, presets) =>
        submissionPolicy.setTypingFxConfiguration(value, presets),
    }),
  }, TypingFxRow))

  const viewTabs = (): ViewTab[] => {
    const tabs: ViewTab[] = []
    const seen = new Set<string>()
    const candidates = [
      ...slots.entries('conversation.view.resident'),
      ...slots.entries('conversation.view'),
    ].sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
    for (const entry of candidates) {
      const id = entry.options.id
      /* v8 ignore next -- list registration validates id at load. */
      if (id === undefined || seen.has(id)) continue
      if (!ctx.configForms.developerTools.enabled.getSnapshot() && id === TRAJECTORY_VIEW_ID) continue
      seen.add(id)
      tabs.push({
        id,
        label: resolveSlotLabel(entry.options.label) ?? id,
      })
    }
    return tabs
  }
  const collectResidentViewIds = (): readonly string[] => {
    const ids: string[] = []
    for (const entry of slots.entries('conversation.view.resident')) {
      if (entry.options.id !== undefined) ids.push(entry.options.id)
    }
    return ids
  }
  const activateView = (sessionId: SessionId, preferred: string | null): void => {
    const active = resolveActiveView(viewTabs(), preferred)
    if (active !== undefined) uiConversation.binding(sessionId).activate(active.id)
  }
  const restoreView = (sessionId: SessionId): void => {
    activateView(sessionId, readConversationViewPreference(sessionId))
  }
  const conversationViews = createSnapshotStore<readonly ViewTab[]>(viewTabs())
  const residentViewIds = createSnapshotStore<readonly string[]>(collectResidentViewIds())
  const viewPins = createViewPins()
  const viewActions = {
    getSnapshot: () => slots.entriesOfSlot('conversation.session.header.views.actions').length > 0,
    subscribe: (listener: () => void) => slots.subscribe('conversation.session.header.views.actions', listener),
  }
  const bindings = new Set<SessionBinding>()
  const trackedBindings = new WeakSet<SessionBinding>()
  const trackBinding = (binding: SessionBinding): void => {
    if (trackedBindings.has(binding)) return
    trackedBindings.add(binding)
    bindings.add(binding)
    binding.ctx.effect(() => () => {
      bindings.delete(binding)
      sessionStores.delete(binding.sessionId)
    }, 'ui-conversation: active Provider binding')
  }
  const refreshViews = (): void => {
    const current = conversationViews.getSnapshot()
    const next = viewTabs()
    const unchanged = current.length === next.length
      && current.every((tab, index) => {
        const candidate = next.at(index)
        return candidate !== undefined && tab.id === candidate.id && tab.label === candidate.label
      })
    if (!unchanged) conversationViews.set(next)
    const currentResident = residentViewIds.getSnapshot()
    const nextResident = collectResidentViewIds()
    const residentUnchanged = currentResident.length === nextResident.length
      && currentResident.every((id, index) => id === nextResident[index])
    if (!residentUnchanged) residentViewIds.set(nextResident)
    for (const binding of bindings) restoreView(binding.sessionId)
  }
  ctx.effect(() => {
    const disposeViews = slots.subscribe('conversation.view', refreshViews)
    const disposeResidentViews = slots.subscribe('conversation.view.resident', refreshViews)
    const disposeLocale = ctx.locale.subscribe(refreshViews)
    const disposeDeveloperTools = ctx.configForms.developerTools.enabled.subscribe(refreshViews)
    return () => {
      disposeDeveloperTools()
      disposeLocale()
      disposeResidentViews()
      disposeViews()
    }
  }, 'ui-conversation: View selection')

  const stop = (sessionId: SessionId): void => {
    scopedConversation(sessions, sessionId).cancel().catch((_error: unknown) => {
      // Stop failure is published through Session promptError.
    })
  }
  const stopShortcut = createSnapshotStore<readonly string[]>([])
  ctx.inject(['shortcuts'], (scope) => {
    const fixedInputs: readonly ShortcutFixedCommand[] = [
      { id: 'fixed.send' as ShortcutCommandId, label: () => t('input.send'), keys: ['Enter'],
        bindings: [{ code: 'Enter', modifiers: [] }], group: 'input' },
      { id: 'fixed.newline' as ShortcutCommandId, label: () => t('shortcut.newline'),
        keys: scope.shortcuts.describeBinding({ code: 'Enter', modifiers: ['shift'] }).keys,
        bindings: [{ code: 'Enter', modifiers: ['shift'] }], group: 'input' },
      { id: 'fixed.complementary' as ShortcutCommandId, label: () => t('shortcut.complementary'),
        keys: scope.shortcuts.describeBinding({ code: 'Enter', modifiers: ['primary'] }).keys,
        bindings: [{ code: 'Enter', modifiers: ['control'] }, { code: 'Enter', modifiers: ['meta'] }], group: 'input' },
      { id: 'fixed.slash' as ShortcutCommandId, label: () => t('shortcut.slash'), keys: ['/'],
        bindings: [{ code: 'Slash', modifiers: [] }], group: 'input' },
      { id: 'fixed.mention' as ShortcutCommandId, label: () => t('shortcut.mention'), keys: ['@'],
        bindings: [{ code: 'Digit2', modifiers: ['shift'] }], group: 'input' },
    ]
    for (const command of fixedInputs) {
      scope.effect(() => scope.shortcuts.registerFixed(command), `ui-conversation: ${command.id}`)
    }
    scope.effect(() => installStopShortcut(
      scope.shortcuts, sessions, binding => uiConversation.binding(binding).openTurn, ctx.uiSession, stop,
    ), 'ui-conversation: fixed stop input')
    scope.effect(() => {
      const command: ShortcutFixedCommand = {
        id: 'response.stop' as ShortcutCommandId, label: () => t('input.stop'), keys: ['Esc', 'Esc'], bindings: [{ code: 'Escape', modifiers: [] }], group: 'input',
      }
      const dispose = scope.shortcuts.registerFixed(command)
      stopShortcut.set(command.keys)
      return () => { stopShortcut.set([]); dispose() }
    }, 'ui-conversation: fixed stop reference')
  })

  const inputHub = new InputHub(ctx, t)
  const composerBlocks = new ComposerBlockRegistry()

  // The model-fact registry: the same push direction publishes the session's
  // current provider route for composer-dock entries (see model-facts.ts).
  const composerModelFacts = new ComposerModelFactRegistry()
  const composerModelCatalog = new ComposerModelCatalogRegistry()

  ctx.inject(['commandUi'], (scope) => {
    const commands = scope.get('commandUi') as FileCommandRegistry
    scope.effect(() => commands.register({
      name: 'file',
      label: () => t('input.file'),
      icon: IconPaperclipOutlineRegular,
      available: session => inputHub.canPickFiles(session.sessionId),
      ui: { kind: 'action', run: (session) => { inputHub.pickFiles(session.sessionId) } },
    }), 'ui-conversation: File action')
  })

  // Conversation assembly and input share the Session binding lifecycle. The
  // source roster is installed before any consuming Slot entry.
  ctx.uiSession.provide({
    hooks: ['conversation', 'input'],
    props: ['inputActions'],
    resolve: (binding) => {
      trackBinding(binding)
      const shell = inputHub.shellFor(binding)
      const conversation = uiConversation.binding(binding)
      restoreView(binding.sessionId)
      return {
        hooks: {
          conversation: conversation.snapshot,
          input: shell.state,
        },
        props: { inputActions: shell.actions },
      }
    },
  })

  const drafts = new ConversationDrafts(sessions, inputHub, (nextId, ids, ordinary) => {
    concreteConversation(ctx).rebindDraftFiles(nextId, ids, ordinary)
  })

  const buildComposerSessionFace = (sessionId: SessionId): SurfaceComposerSessionFace => {
    const conversation = concreteConversation(ctx)
    const shell = inputHub.shell(sessionId)
    const inputTriggers = inputHub.inputTriggers(sessionId)
    const bridge = hostPathBridge()
    return {
      keyboard: shell,
      requestNextPrompt: async (signal, options) => {
        const connection = ctx.get('connection') as ConnectionHandle
        const payload: NextPromptRequest = {
          sessionId,
          ...(options?.force === true ? { force: true } : {}),
          ...(options?.skipped !== undefined && options.skipped.length > 0 ? { skipped: options.skipped } : {}),
        }
        const response = await connection.rpc.call('/api', NEXT_PROMPT_ENDPOINT, payload, signal)
        if (!response.ok) throw new Error(response.error.message)
        return nextPromptResultSchema.parse(response.value)
      },
      addFiles: (files, directories = new Set()) => {
        if (sessions.binding(sessionId) === undefined) return t('file.sessionUnavailable')
        const { phase } = shell.snapshot
        if (phase === 'adjudicating' || phase === 'submitting' || phase === 'sending') {
          return t('attachment.dropBlocked')
        }
        const uploads: File[] = []
        const references: ReferenceInsert[] = []
        for (const file of files) {
          const directory = directories.has(file)
          if (bridge === undefined && directory) return t('attachment.directoryDesktopOnly')
          const path = bridge?.pathFor(file) ?? ''
          if (directory && path === '') return t('attachment.pathUnavailable')
          if (path === '' || (!directory && isImageMediaType(file.type))) {
            uploads.push(file)
            continue
          }
          // The dropped path stays absolute, so the sent text names the same file after the Session's directory moves.
          // A completed directory chip needs closed quotes; the directory grammar keeps them open for drill.
          const mention = formatFileMention({ path: directory ? `${path}/` : path, kind: 'file' }, false)
          if (mention === undefined) return t('attachment.pathUnsupported')
          const label = workspaceTitleOf(path) || file.name
          references.push({
            source: 'reference', ref: mention, label: directory ? `${label}/` : label,
            appearance: directory ? 'folder' : 'file', clipboardText: mention,
          })
        }
        try {
          // The Host stages uploads for ordinary Sessions only; a subagent continuation's images travel inline.
          const ordinary = sessions.binding(sessionId)?.session.getSnapshot().subagent === null
          const created = conversation.createDrafts(sessionId, uploads, ordinary)
          if (!shell.addFiles(references, created.map(draft => draft.id))) {
            conversation.releaseDraftAttachments(created)
            return t('attachment.dropBlocked')
          }
          return null
        } catch (error: unknown) {
          if (error instanceof UnsupportedImageMediaTypeError) return t('image.unsupportedType')
          return error instanceof Error ? error.message : String(error)
        }
      },
      removeAttachment: (id) => {
        if (shell.removeAttachment(id)) conversation.releaseDraftAttachment(id)
      },
      resolveDraftAttachments: ids => conversation.resolveDraftAttachments(ids),
      retryFileUpload: (id) => {
        if (sessions.binding(sessionId) !== undefined) conversation.retryFileUpload(sessionId, id)
      },
      toggleCommandMenu: inputTriggers === undefined
        ? undefined
        : (selection) => {
          shell.dismissPopup()
          const snapshot = shell.snapshot
          inputTriggers.toggleSource('command', {
            trigger: '/',
            query: '',
            quoted: false,
            position: snapshot.draft.slice(0, selection.start).trim() === '' ? 'leading' : 'inline',
            span: { ...selection, draftRev: snapshot.draftRev },
          })
        },
      stop: () => { stop(sessionId) },
      retry: (failureSeq) => { inputHub.retry(sessionId, failureSeq) },
      notices: shell.notices,
      lexicon: shell.lexicon,
      menuLauncher: inputTriggers?.launcher ?? ABSENT_MENU_LAUNCHER,
    }
  }

  const surfaceSourcesCache = new WeakMap<SessionBinding, SurfaceSessionSources>()
  const mainSessionIdSource: HostObservable<SessionId | undefined> = {
    getSnapshot: () => ctx.uiSession.adapter.current.getSnapshot().key as SessionId | undefined,
    subscribe: listener => ctx.uiSession.adapter.current.subscribe(listener),
  }

  const moveDraftBetween = (fromId: SessionId | undefined, nextId: SessionId): void => {
    if (fromId === undefined || fromId === nextId) return
    drafts.move(fromId, nextId)
  }

  const openViewForSession = (sessionId: SessionId | undefined, view: string, focus: ConversationFocus): void => {
    if (sessionId === undefined || !viewTabs().some(tab => tab.id === view)) return
    const definition = uiConversation.views.entries().find(entry => entry.target === view)
    if (definition?.accepts?.includes(focus.kind) !== true) return
    activateView(sessionId, view)
    storeForSession(sessionId).actions.openView(view, focus)
  }
  const inspectionTarget = (kind: ConversationFocusKind) => uiConversation.views.entries().find(definition =>
    definition.accepts?.includes(kind) === true
    && conversationViews.getSnapshot().some(view => view.id === definition.target),
  )
  const inspect = (sessionId: SessionId | undefined, focus: ConversationFocus): void => {
    const target = inspectionTarget(focus.kind)
    if (target !== undefined) openViewForSession(sessionId, target.target, focus)
  }

  const surfaceSession: SurfaceSessionResolver = {
    mainSessionId: mainSessionIdSource,
    resolve: (sessionId) => {
      if (sessionId === undefined) return undefined
      const binding = sessions.binding(sessionId)
      if (binding === undefined) return undefined
      const cached = surfaceSourcesCache.get(binding)
      if (cached !== undefined) return cached
      trackBinding(binding)
      const shell = inputHub.shellFor(binding)
      const conversation = uiConversation.binding(binding)
      restoreView(binding.sessionId)
      const remoteAccess = ctx.get('remoteAccess')! // Required by uiSession.
      const resolved: SurfaceSessionSources = {
        sessionId: binding.sessionId,
        session: binding.session,
        conversation: conversation.snapshot,
        input: shell.state,
        inputActions: shell.actions,
        projection: key => binding.session.projections.faceOf(key as never),
        access: action => remoteAccess.source('session', binding.sessionId, action),
        composerBlock: composerBlocks.storeFor(binding.sessionId),
        composerBar: buildComposerSessionFace(binding.sessionId),
        conversationStore: storeForSession(binding.sessionId),
        bindDraftPersistence: write => shell.bindDraftPersistence(write),
        openView: (view, focus) => { openViewForSession(binding.sessionId, view, focus) },
        inspectCall: callId => { inspect(binding.sessionId, { kind: 'tool-call', callId }) },
        inspectRequest: (turn, step) => { inspect(binding.sessionId, { kind: 'request', turn, step }) },
      }
      surfaceSourcesCache.set(binding, resolved)
      return resolved
    },
    subscribeBindings: (listener) => {
      const offMain = ctx.uiSession.adapter.current.subscribe(listener)
      const offList = sessions.list.subscribe(listener)
      return () => {
        offMain()
        offList()
      }
    },
    moveDraft: moveDraftBetween,
  }

  const shellInjected: ConversationShellInjected = {
    openWorkspace: (workspaceId, adopt) => workspaceNavigation.openWorkspace(workspaceId, adopt),
    surfaceSession,
  }

  const registerConversationRoot = () => slots.register({
    name: 'main.conversation',
    children: {
      'conversation.header': { kind: 'single', scope: 'root' },
    },
  }, ConversationRoot)

  const registerConversationContent = () => slots.registerFactory({
    name: 'conversation.content',
    scope: 'root',
    locale: NS,
    children: {
      'conversation.session': { kind: 'single', scope: 'root' },
      'conversation.composer': { kind: 'chain', scope: 'session' },
      'conversation.composer.bar': { kind: 'single', scope: 'root' },
      'conversation.surface.scope': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
      'conversation.hero.frame': { kind: 'hoc', scope: 'root' },
      'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
      'conversation.hero.workspace': { kind: 'single', scope: 'root' },
      'conversation.hero.agentPreset': { kind: 'single', scope: 'session-maybe' },
      'conversation.hero.options': { kind: 'list', scope: 'session-maybe' },
    },
    slots: {
      views: { scope: 'root' },
      widthControls: { scope: 'root' },
    },
    inject: (legacySessionId?: SessionId): ConversationInjected => {
      const resolveFromId = (explicit?: SessionId): SessionId | undefined =>
        explicit ?? legacySessionId ?? mainSessionIdSource.getSnapshot()
      const moveDraft = (nextId: SessionId): void => {
        moveDraftBetween(resolveFromId(), nextId)
      }
      return {
        surfaceSession,
        hooks: {
          composerBlock: legacySessionId === undefined ? ABSENT_BLOCK : composerBlocks.storeFor(legacySessionId),
        },
        moveDraft,
        selectNoDirectory: (fromId?: SessionId) => workspaceNavigation.openNoDirectory((nextId) => {
          moveDraftBetween(resolveFromId(fromId), nextId)
        }),
        openWithDraft: (nextId, fromId?: SessionId) => {
          workspaceNavigation.openSession(nextId, (targetId) => {
            moveDraftBetween(resolveFromId(fromId), targetId)
          })
        },
      }
    },
  }, ConversationContent)

  const registerSurfaceScopeBridge = () => slots.register({
    name: 'conversation.surface.scope',
  }, ConversationSurfaceScopeBridge)

  const registerConversationSession = () => slots.register({
    name: 'conversation.session',
    children: {
      'conversation.session.body': { kind: 'chain', scope: 'session' },
      'conversation.view': { kind: 'list', scope: 'session' },
      'conversation.view.resident': { kind: 'list', scope: 'root' },
    },
    inject: (legacySessionId?: SessionId): ConversationSessionInjected => {
      const resolveSessionId = (): SessionId | undefined =>
        legacySessionId ?? mainSessionIdSource.getSnapshot()
      const openView = (view: string, focus: ConversationFocus): void => {
        openViewForSession(resolveSessionId(), view, focus)
      }
      const inspectCall = (callId: string): void => { inspect(resolveSessionId(), { kind: 'tool-call', callId }) }
      const inspectRequest = (turn: number, step: number): void => { inspect(resolveSessionId(), { kind: 'request', turn, step }) }
      const subscribeInspection = (listener: () => void): () => void => {
        const disposeViews = conversationViews.subscribe(listener)
        const disposeDefinitions = uiConversation.views.subscribe(listener)
        return () => { disposeViews(); disposeDefinitions() }
      }
      return {
        surfaceSession,
        hooks: {
          conversationViews,
          residentViewIds,
          inspectCall: {
            getSnapshot: () => inspectionTarget('tool-call') === undefined ? undefined : inspectCall,
            subscribe: subscribeInspection,
          },
          inspectRequest: {
            getSnapshot: () => inspectionTarget('request') === undefined ? undefined : inspectRequest,
            subscribe: subscribeInspection,
          },
        },
        bindDraftPersistence: (write) => {
          const targetId = resolveSessionId()
          return targetId === undefined ? () => {} : inputHub.shell(targetId).bindDraftPersistence(write)
        },
        openView,
      }
    },
  }, ConversationSession)

  const registerHeader = () => slots.register({
    name: 'conversation.header',
    children: {
      'conversation.header.leading': { kind: 'single', scope: 'root' },
      'conversation.session.header': { kind: 'single', scope: 'session' },
    },
    inject: (): ConversationHeaderInjected => ({
      surfaceSession,
      hooks: {
        shellMode: ctx.get('layout')?.shellMode ?? FALLBACK_SHELL_MODE_OBSERVABLE,
      },
    }),
  }, ConversationHeader)

  const registerSessionHeader = () => slots.register({
    name: 'conversation.session.header',
    residency: 'rebind',
    locale: NS,
    children: {
      'conversation.session.header.lineage': { kind: 'single', scope: 'session' },
      'conversation.session.header.leading': { kind: 'single', scope: 'session' },
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.session.header.corner': { kind: 'single', scope: 'session' },
      'conversation.session.header.views.actions': { kind: 'list', scope: 'root' },
    },
    inject: (sessionId?: SessionId): ConversationSessionHeaderInjected => {
      const layout = ctx.get('layout')
      const sessionStore = sessionId === undefined ? undefined : storeForSession(sessionId)
      return {
        hooks: {
          ...(sessionStore === undefined ? {} : { store: sessionStore }),
          conversationViews,
          viewTabs: submissionPolicy.viewTabs,
          entryPins: viewPins.unpinned,
          entryActions: viewActions,
          shellMode: layout?.shellMode ?? FALLBACK_SHELL_MODE_OBSERVABLE,
          layoutChrome: layout?.chrome ?? FALLBACK_LAYOUT_CHROME_OBSERVABLE,
        },
        setPinned: viewPins.setPinned,
        open: (id) => { workspaceNavigation.openSession(id) },
        selectView: (view) => {
          if (sessionId === undefined || sessionStore === undefined) return
          activateView(sessionId, view)
          sessionStore.actions.setView(view)
        },
        renderDesktopTrailing: only => ctx.get('layout')?.renderDesktopTrailing?.(only) ?? null,
      }
    },
  }, ConversationSessionHeader)

  const fileIntake = createComposerFileIntake()
  const registerComposerBar = () => slots.register({
    name: 'conversation.composer.bar',
    locale: NS,
    children: {
      ...inputBarChildren,
      'conversation.composer.dock.leading': { kind: 'list', scope: 'session-maybe' },
      'conversation.composer.dock': {
        kind: 'list', scope: 'session',
        inject: { hooks: { statsLine: submissionPolicy.statsLine } },
      },
    },
    inject: (legacySessionId?: SessionId): ComposerBarInjected => {
      const conversation = ctx.get('conversation') as ConversationController | undefined
      if (legacySessionId === undefined) {
        return {
          surfaceSession,
          registerFileIntake: fileIntake,
          keyboard: undefined,
          requestNextPrompt: undefined,
          addFiles: undefined,
          removeAttachment: undefined,
          resolveDraftAttachments: undefined,
          retryFileUpload: undefined,
          toggleCommandMenu: undefined,
          stop: undefined,
          retry: undefined,
          hooks: {
            stopShortcut,
            busyEnter: submissionPolicy.busyEnter,
            nextPrompt: submissionPolicy.nextPrompt,
            fileUploads: conversation?.fileUploads ?? ABSENT_FILE_UPLOADS,
            notices: ABSENT_NOTICES,
            lexicon: ABSENT_LEXICON,
            menuLauncher: ABSENT_MENU_LAUNCHER,
            composerBeam: submissionPolicy.composerBeam,
            composerBeamStyle: submissionPolicy.composerBeamStyle,
            composerResize: submissionPolicy.composerResize,
            composerResizeHeight: submissionPolicy.composerResizeHeight,
            composerResizeWidth: submissionPolicy.composerResizeWidth,
            typingFx: submissionPolicy.typingFx,
            typingFxStyle: submissionPolicy.typingFxStyle,
          },
          setComposerResizeSize: (size) => { submissionPolicy.setComposerResizeSize(size) },
        }
      }
      const face = buildComposerSessionFace(legacySessionId)
      return {
        surfaceSession,
        registerFileIntake: fileIntake,
        keyboard: face.keyboard,
        requestNextPrompt: face.requestNextPrompt,
        addFiles: face.addFiles,
        removeAttachment: face.removeAttachment,
        resolveDraftAttachments: face.resolveDraftAttachments,
        retryFileUpload: face.retryFileUpload,
        toggleCommandMenu: face.toggleCommandMenu,
        stop: face.stop,
        retry: face.retry,
        hooks: {
          stopShortcut,
          busyEnter: submissionPolicy.busyEnter,
          nextPrompt: submissionPolicy.nextPrompt,
          fileUploads: concreteConversation(ctx).fileUploads,
          notices: face.notices,
          lexicon: face.lexicon,
          menuLauncher: face.menuLauncher,
          composerBeam: submissionPolicy.composerBeam,
          composerBeamStyle: submissionPolicy.composerBeamStyle,
          composerResize: submissionPolicy.composerResize,
          composerResizeHeight: submissionPolicy.composerResizeHeight,
          composerResizeWidth: submissionPolicy.composerResizeWidth,
          typingFx: submissionPolicy.typingFx,
          typingFxStyle: submissionPolicy.typingFxStyle,
        },
        setComposerResizeSize: (size) => { submissionPolicy.setComposerResizeSize(size) },
      }
    },
  }, InputBar)

  ctx.plugin(ConversationController, {
    input: inputHub,
    blocks: composerBlocks,
    modelFacts: composerModelFacts,
    modelCatalog: composerModelCatalog,
    drafts,
    maxConcurrentFileUploads: fileUploadLimit,
  })
  // During a live rebuild the layout can already be mounted when this plugin
  // starts. Expose the composer only while its controller is available.
  ctx.inject(['conversation'], (scope) => {
    scope.slots.inject('main', function* () {
      yield slots.register({
        name: 'main',
        key: 'conversation',
        children: { 'main.conversation': { kind: 'single', scope: 'root', inject: shellInjected } },
      }, ConversationPanel)
      yield registerConversationRoot()
      yield registerConversationContent()
      yield registerSurfaceScopeBridge()
      yield registerConversationSession()
      yield registerHeader()
      yield registerSessionHeader()
      yield registerComposerBar()
      // Peak/valley dock must wait for the conversation children table; a
      // bare register here throws when apply runs before layout declares
      // the conversation slot (apply-wiring).
      yield slots.register({
        name: 'conversation.composer.dock',
        id: 'peak-valley',
        order: 2,
        locale: NS,
        inject: (sessionId: SessionId): PeakValleyRowInjected => ({
          hooks: {
            peakValley: submissionPolicy.officialPeakValley,
            modelProvider: composerModelFacts.storeFor(sessionId),
            sessionCost: submissionPolicy.sessionCost,
            costPrices: submissionPolicy.sessionCostPrices,
          },
        }),
      }, PeakValleyRow)
    })
  })
  ctx.plugin(todoDockEntry)
  ctx.plugin(queueDockEntry)
}
