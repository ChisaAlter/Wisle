/**
 * Browser half of the browse directory-picker backend: fills ui-workspace's
 * three directory-flow holes with the in-app Select Workspace Directory dialog
 * (figma `Harness` 813-23126 family), driving the node half's
 * `directoryPicker/list`/`directoryPicker/createDirectory` primitives.
 * Each flow entry also declares a `.remote` child hole so a remote-workspace
 * plugin mounts a remote pane inside the same dialog, reached through the
 * dialog's local/remote tab strip — an empty remote hole leaves the strip
 * unrendered and the local pane alone. Mounting this package therefore
 * composes both sides of the browse interaction with one cordis.yml row; no
 * client code branches on a capability kind. The dialog's copy is
 * locale-registered here — the flow package owns its own strings.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the SlotFactoryMap merge below and the hole owner's conversation contract.
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { HostObservable, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from './contract/slots.ts'
import type { BrowseFlowInjected, DirectoryBrowserDialogProps } from './flow.ts'
import {
  BrowseDirectoryFlow, BrowseDirectoryFlowHero, BrowseDirectoryFlowPicker, BrowseDirectoryFlowSidebar, DirectoryBrowserDialog,
} from './flow.ts'
import type { RemoteFlowSlotName } from './contract/slots.ts'
import { createPickerPreferenceStore } from './store.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
export type { RemoteFlowOwnerProps, RemoteFlowSlotName } from './contract/slots.ts'

export type { DirectoryBrowserDialogProps } from './flow.ts'
export type { DirectoryBrowserListing } from './DirectoryBrowser.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    /**
     * In-app browse picking interaction, from an owner's `open` request to its
     * one outcome. Input props are the owner conversation of a directory-flow
     * hole; the Factory injects the Host listing/creation primitives and its
     * own copy. A confirmed directory reaches `onPicked`, dismissal reaches
     * `onCancel`, and browse failures stay inside the dialog's alert surfaces
     * rather than driving `onError`.
     */
    'directory.browser.web': {
      scope: 'root'
      props: DirectoryFlowOwnerProps
      inject: BrowseFlowInjected
    }
    /**
     * Reusable in-app directory dialog for an owner with its own directory
     * source. Input props carry the listing call, optional child creation,
     * dialog state, and pick callbacks; the Factory injects its localized copy.
     * Nothing renders where the provider is not composed.
     */
    'directory.browser.dialog': {
      scope: 'root'
      props: DirectoryBrowserDialogProps
      inject: { t: TranslateNS<typeof NS> }
    }
  }
}

/** Required services (cordis fiber inject): the slot registry, workspace UI service, and locale. */
export const inject = ['slots', 'uiWorkspace', 'locale']

/**
 * Client plugin body: register the dialog's dictionaries and both Factory
 * definitions, all owned by this plugin's fiber.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, {
    zh: {
      ...zh,
      'browser.goHome': '转到主目录',
      'browser.computer': '此电脑',
      'browser.retry': '重试',
      'browser.dismiss': '关闭提示',
      'browser.close': '关闭',
      'browser.tabLocal': '本机',
      'browser.tabRemote': '远程',
      'browser.nativePicker': 'Windows 系统选择器',
      'browser.nativeDescription': '使用 Windows 系统窗口选择本地目录。关闭开关可切回应用内浏览。',
      'browser.openNative': '选择文件夹',
      'browser.openingNative': '选择中…',
    },
    en: {
      ...en,
      'browser.goHome': 'Go to Home',
      'browser.computer': 'This PC',
      'browser.retry': 'Retry',
      'browser.dismiss': 'Dismiss notification',
      'browser.close': 'Close',
      'browser.tabLocal': 'Local',
      'browser.tabRemote': 'Remote',
      'browser.nativePicker': 'Windows folder picker',
      'browser.nativeDescription': 'Choose a local folder with the Windows dialog. Turn off to browse in-app.',
      'browser.openNative': 'Choose folder',
      'browser.openingNative': 'Choosing…',
    },
    ja: { ...ja, 'browser.close': '閉じる' },
    es: { ...es, 'browser.close': 'Cerrar' },
    fr: { ...fr, 'browser.close': 'Fermer' },
    de: { ...de, 'browser.close': 'Schließen' },
    ru: { ...ru, 'browser.close': 'Закрыть' },
    pt: { ...pt, 'browser.close': 'Fechar' },
  }), 'directory-picker-browse: dialog dictionaries')

  // Each flow entry declares its own `.remote` child hole (the registry
  // rejects a child key declared twice, so one shared key cannot serve both
  // parents). The dialog renders the hole through its local/remote tab
  // strip; an unoccupied hole leaves the strip unrendered and the local
  // pane alone. Occupancy rides a HostObservable per hole, the same shape
  // ui-workspace uses for the flow holes themselves.
  const remoteFlowSource = (hole: RemoteFlowSlotName): HostObservable<boolean> => ({
    getSnapshot: () => ctx.slots.entries(hole).length > 0,
    subscribe: listener => ctx.slots.subscribe(hole, listener),
  })
  const preferenceHandle = createPickerPreferenceStore()
  const preferenceInstance = preferenceHandle.create()
  const preferences: typeof preferenceHandle = { ...preferenceHandle, create: () => preferenceInstance }
  const shell = (globalThis as typeof globalThis & { shell?: {
    platform?: string
    pickWorkspaceDirectory?: (options: { defaultPath?: string; title: string }) => Promise<string | null>
  } }).shell
  const pickNativeDirectory = shell?.platform === 'win32' && typeof shell.pickWorkspaceDirectory === 'function'
    ? shell.pickWorkspaceDirectory.bind(shell)
    : undefined
  const injected = (remoteHole: RemoteFlowSlotName) => (): BrowseFlowInjected => ({
    listDirectory: (path, signal) => ctx.uiWorkspace.listDirectory(path, signal),
    createDirectory: (path, name) => ctx.uiWorkspace.createDirectory(path, name),
    pickNativeDirectory,
    hooks: { remoteFlow: remoteFlowSource(remoteHole) },
    t: ctx.locale.bind(NS),
  })
  const factoryInjected = (): BrowseFlowInjected => ({
    listDirectory: (path, signal) => ctx.uiWorkspace.listDirectory(path, signal),
    createDirectory: (path, name) => ctx.uiWorkspace.createDirectory(path, name),
    pickNativeDirectory,
    t: ctx.locale.bind(NS),
  })
  ctx.slots.registerFactory({
    name: 'directory.browser.web',
    scope: 'root',
    inject: factoryInjected,
  }, BrowseDirectoryFlow)
  ctx.slots.registerFactory({
    name: 'directory.browser.dialog',
    scope: 'root',
    inject: (): { t: TranslateNS<typeof NS> } => ({ t: ctx.locale.bind(NS) }),
  }, DirectoryBrowserDialog)
  // Every declaration lifetime must be live before the set installs; the
  // generator makes the three registrations one transactional effect. The
  // nesting order is arbitrary; no hole has precedence.
  ctx.slots.inject('conversation.hero.workspace.directoryFlow', () =>
    ctx.slots.inject('sidebar.workspaces.directoryFlow', () =>
      ctx.slots.inject('workspace.picker.directoryFlow', function* () {
        yield ctx.slots.register({
          name: 'conversation.hero.workspace.directoryFlow',
          children: {
            'conversation.hero.workspace.directoryFlow.remote': { kind: 'single', scope: 'root' },
          },
          store: preferences,
          inject: injected('conversation.hero.workspace.directoryFlow.remote'),
        }, BrowseDirectoryFlowHero)
        yield ctx.slots.register({
          name: 'sidebar.workspaces.directoryFlow',
          children: {
            'sidebar.workspaces.directoryFlow.remote': { kind: 'single', scope: 'root' },
          },
          store: preferences,
          inject: injected('sidebar.workspaces.directoryFlow.remote'),
        }, BrowseDirectoryFlowSidebar)
        yield ctx.slots.register({
          name: 'workspace.picker.directoryFlow',
          children: {
            'workspace.picker.directoryFlow.remote': { kind: 'single', scope: 'root' },
          },
          store: preferences,
          inject: injected('workspace.picker.directoryFlow.remote'),
        }, BrowseDirectoryFlowPicker)
      })))
}
