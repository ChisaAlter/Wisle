/**
 * Component Factory definitions owned by the browse picker package. The
 * in-package `DirectoryBrowser.tsx` dialog is the implementation behind two
 * definitions: `directory.browser.web`, which adapts a workspace directory-flow
 * owner onto it, and `directory.browser.dialog`, which lets any owner supply its
 * own listing source without importing this package's component. Same-package
 * tests exercise these modules directly.
 */
import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { DirectoryListing } from '@deepseek-ai/dsh-api-remotes/client'
import type { Translate } from '@deepseek-ai/dsh-client-locale/client'
import type { HostObservable, PropsHooks, PropsRenderSlots, PropsRuntime, PropsStore, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { createPickerPreferenceStore } from './store.ts'
// Type-only: the owner contract and SlotMap merge declaring the directory-flow holes.
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { RemoteFlowOwnerProps } from './contract/slots.ts'
import {
  DirectoryBrowser,
  type DirectoryBrowserCreate,
  type DirectoryBrowserLabels,
  type DirectoryBrowserProps,
} from './DirectoryBrowser.tsx'
import type { NS } from './locales.ts'

/** Injected face: the browse wire calls and copy the dialog drives (bound in apply's closure). */
export interface BrowseFlowInjected {
  /** List one directory level through the Host; absent path means the Host home. */
  listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>
  /** Create one child directory under an existing parent. */
  createDirectory: (path: string, name: string) => Promise<string>
  /** Windows desktop chooser, absent in browsers and on other platforms. */
  pickNativeDirectory?: ((options: { defaultPath?: string; title: string }) => Promise<string | null>) | undefined
  /** Localized dialog copy (this package's namespace). */
  t: TranslateNS<typeof NS>
}

/** Slot-entry injected face including the remote-flow occupancy hook. */
export interface BrowseFlowSlotInjected extends BrowseFlowInjected {
  hooks: {
    /** True while this entry's remote-workspace child hole is occupied. */
    remoteFlow: HostObservable<boolean>
  }
}

/** The definition reads only its input props (owner conversation) and injected face. */
export type BrowseDirectoryFlowProps = DirectoryFlowOwnerProps & BrowseFlowInjected

/**
 * The visible copy of the dialog, from this package's namespace.
 * @param t - the namespace-bound translator.
 * @returns every fixed label the dialog shows.
 */
function labelsOf(t: TranslateNS<typeof NS>): DirectoryBrowserLabels {
  return {
    title: t('browser.title'),
    home: t('browser.home'),
    cancel: t('browser.cancel'),
    open: t('browser.open'),
    editPath: t('browser.editPath'),
    loading: t('browser.loading'),
    truncated: t('browser.truncated'),
    showHidden: t('browser.showHidden'),
  }
}

/** Component-side view of the injected hooks compartment: the bound occupancy selector hook. */
export type BrowseFlowHooks = PropsHooks<BrowseFlowSlotInjected['hooks']>

type HeroRemoteSlot = 'conversation.hero.workspace.directoryFlow.remote'
type SidebarRemoteSlot = 'sidebar.workspaces.directoryFlow.remote'
type PickerRemoteSlot = 'workspace.picker.directoryFlow.remote'

type HeroFlowProps =
  PropsRuntime<'conversation.hero.workspace.directoryFlow'>
  & Omit<BrowseFlowInjected, 'hooks'>
  & BrowseFlowHooks
  & PropsStore<ReturnType<typeof createPickerPreferenceStore>>
  & PropsRenderSlots<HeroRemoteSlot>

type SidebarFlowProps =
  PropsRuntime<'sidebar.workspaces.directoryFlow'>
  & Omit<BrowseFlowInjected, 'hooks'>
  & BrowseFlowHooks
  & PropsStore<ReturnType<typeof createPickerPreferenceStore>>
  & PropsRenderSlots<SidebarRemoteSlot>

type PickerFlowProps =
  PropsRuntime<'workspace.picker.directoryFlow'>
  & Omit<BrowseFlowInjected, 'hooks'>
  & BrowseFlowHooks
  & PropsStore<ReturnType<typeof createPickerPreferenceStore>>
  & PropsRenderSlots<PickerRemoteSlot>

/**
 * The optional folder-creation face: the owner's call and this namespace's copy.
 * @param directory - the owner's create call.
 * @param t - the namespace-bound translator.
 * @returns the create face the dialog renders when its owner offers creation.
 */
function createOf(directory: DirectoryBrowserCreate['directory'], t: TranslateNS<typeof NS>): DirectoryBrowserCreate {
  return {
    directory,
    labels: {
      newFolder: t('browser.newFolder'),
      folderName: t('browser.folderName'),
      untitledFolder: t('browser.untitledFolder'),
      createIn: name => t('browser.createIn', { name }),
      create: t('browser.create'),
    },
  }
}

/**
 * Adapts a workspace directory-flow owner onto the dialog for the `directory.browser.web` Factory.
 */
export function BrowseDirectoryFlow(props: BrowseDirectoryFlowProps): ReactElement {
  return createElement(DirectoryBrowser, {
    open: props.open,
    busy: props.busy,
    listDirectory: props.listDirectory,
    create: createOf(props.createDirectory, props.t),
    onOpen: props.onPicked,
    onClose: props.onCancel,
    labels: labelsOf(props.t),
    t: props.t as unknown as Translate,
  })
}

/**
 * Shared flow body: the browse dialog plus the remote-workspace pane its
 * remote child hole produces. The occupant's pane stays mounted once first
 * visited (its SSH/machine state survives tab switches); `active` in the
 * owner share is what keeps a hidden pane from acting.
 */
function TabbedDirectoryFlow(props: (HeroFlowProps | SidebarFlowProps | PickerFlowProps) & {
  /** Render the remote-workspace pane for one owner share. */
  renderRemote: (owner: RemoteFlowOwnerProps) => ReactNode
}): ReactElement {
  const remoteAvailable = props.useRemoteFlow(occupied => occupied)
  const useNative = props.useStore(state => state.useNative)
  return createElement(DirectoryBrowser, {
    open: props.open,
    busy: props.busy,
    listDirectory: props.listDirectory,
    createDirectory: props.createDirectory,
    nativePicker: props.pickNativeDirectory === undefined ? undefined : {
      enabled: useNative,
      setEnabled: props.actions.setUseNative,
      pick: props.pickNativeDirectory,
    },
    t: props.t as unknown as Translate,
    onOpen: props.onPicked,
    onClose: props.onCancel,
    remote: remoteAvailable
      ? {
        render: (active: boolean) => props.renderRemote({
          open: props.open,
          active,
          busy: props.busy,
          onPicked: props.onPicked,
          onCancel: props.onCancel,
          onError: props.onError,
        }),
      }
      : undefined,
  })
}

/**
 * Hero-hole occupant: declares the hero remote-workspace child and renders
 * it through the dialog's tab strip. Browse failures (unreadable targets,
 * create conflicts) stay inside the dialog's own alert surfaces, so the
 * owner's `onError` arm is never driven by this occupant.
 * @param props - owner conversation plus the injected browse face.
 * @returns the dialog element (renders nothing while closed).
 */
export function BrowseDirectoryFlowHero(props: HeroFlowProps): ReactElement {
  return createElement(TabbedDirectoryFlow, {
    ...props,
    renderRemote: (owner: RemoteFlowOwnerProps) =>
      props.renderSlot('conversation.hero.workspace.directoryFlow.remote', owner),
  })
}

/**
 * Sidebar-hole occupant: declares the sidebar remote-workspace child and
 * renders it through the dialog's tab strip. Same contract as the hero
 * occupant.
 * @param props - owner conversation plus the injected browse face.
 * @returns the dialog element (renders nothing while closed).
 */
export function BrowseDirectoryFlowSidebar(props: SidebarFlowProps): ReactElement {
  return createElement(TabbedDirectoryFlow, {
    ...props,
    renderRemote: (owner: RemoteFlowOwnerProps) =>
      props.renderSlot('sidebar.workspaces.directoryFlow.remote', owner),
  })
}

/**
 * Shared workspace-picker hole occupant: declares the picker remote-workspace
 * child and renders it through the dialog's tab strip.
 * @param props - owner conversation plus the injected browse face.
 * @returns the dialog element (renders nothing while closed).
 */
export function BrowseDirectoryFlowPicker(props: PickerFlowProps): ReactElement {
  return createElement(TabbedDirectoryFlow, {
    ...props,
    renderRemote: (owner: RemoteFlowOwnerProps) =>
      props.renderSlot('workspace.picker.directoryFlow.remote', owner),
  })
}

/**
 * Input props of the reusable `directory.browser.dialog` Factory: an owner with
 * its own directory source supplies the listing call, dialog state, and pick
 * callbacks. Copy is injected by the Factory; creation is offered only when
 * `createDirectory` is present.
 */
export interface DirectoryBrowserDialogProps {
  /** Dialog visibility. */
  readonly open: boolean
  /** The owner's confirm is in flight: Open disables, the view freezes. */
  readonly busy: boolean
  /** List one level of the owner's directory source; absent path means that source's home. */
  readonly listDirectory: DirectoryBrowserProps['listDirectory']
  /** Optional child-directory creation in the owner's source. */
  readonly createDirectory?: DirectoryBrowserCreate['directory']
  /** The operator confirmed a directory. */
  readonly onOpen: DirectoryBrowserProps['onOpen']
  /** Close without picking. */
  readonly onClose: DirectoryBrowserProps['onClose']
}

/** Definition props: the owner's input plus the labels this package injects. */
export type DirectoryBrowserDialogDefinitionProps = DirectoryBrowserDialogProps & { readonly t: TranslateNS<typeof NS> }

/**
 * Definition of the reusable `directory.browser.dialog` Component Factory. It
 * renders the package-local DirectoryBrowser over any owner-provided listing
 * source; owners reach it through the slot renderer, never by importing the
 * component.
 * @param props - owner input props plus the injected namespace translator.
 * @returns the dialog element (renders nothing while closed).
 */
export function DirectoryBrowserDialog(props: DirectoryBrowserDialogDefinitionProps): ReactElement {
  const { createDirectory, t, ...input } = props
  return createElement(DirectoryBrowser, {
    ...input,
    labels: labelsOf(t),
    t: t as unknown as Translate,
    ...(createDirectory === undefined ? {} : { create: createOf(createDirectory, t) }),
  })
}
