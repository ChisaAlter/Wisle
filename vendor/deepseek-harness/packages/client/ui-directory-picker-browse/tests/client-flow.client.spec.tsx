// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { DirectoryListing } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { allowAllAccess, contextMenuHook, bindSnapshotSelector, responsiveHooks, SlotTestRuntime, themeHooks, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { apply, inject } from '../src/client/index.ts'
import { BrowseDirectoryFlowHero, BrowseDirectoryFlowSidebar, DirectoryBrowserDialog } from '../src/client/flow.ts'
import type { RemoteFlowOwnerProps } from '../src/client/contract/slots.ts'
import { apply as nodeApply } from '../src/index.ts'
import { createPickerPreferenceStore } from '../src/client/store.ts'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

const HOLES = [
  'conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow',
] as const
const REMOTE_HOLES = [
  'conversation.hero.workspace.directoryFlow.remote',
  'sidebar.workspaces.directoryFlow.remote',
  'workspace.picker.directoryFlow.remote',
] as const
const FACTORY = 'factory:directory.browser.web'
const DIALOG_FACTORY = 'factory:directory.browser.dialog'

const HOME = '/home/u'
const homeListing: DirectoryListing = {
  path: HOME,
  home: HOME,
  crumbs: [{ name: '/', path: '/', hidden: false }, { name: 'u', path: HOME, hidden: false }],
  entries: [{ name: 'Documents', path: `${HOME}/Documents`, hidden: false }],
  truncated: false,
}

/** Raw registry bench: observes contributed definitions without needing a render pass. */
async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('locale', new LocaleRuntime(ctx))
  const listDirectory = vi.fn(async (): Promise<DirectoryListing> => homeListing)
  const createDirectory = vi.fn(async (path: string, name: string) => `${path}/${name}`)
  ctx.provide('uiWorkspace', { listDirectory, createDirectory } as never)
  const slots = ctx.get('slots') as SlotRegistry
  const declare = () => slots.register({
    name: 'root',
    children: Object.fromEntries(HOLES.map(name => [name, { kind: 'single', scope: 'root' }])),
  } as never, () => null)
  return { ctx, slots, declare, listDirectory, createDirectory }
}

/** Production slot runtime: a rendered root makes the live definition readable. */
async function runtimeBench() {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  runtime.ctx.provide('locale', new LocaleRuntime(runtime.ctx))
  const listDirectory = vi.fn(async (): Promise<DirectoryListing> => homeListing)
  const createDirectory = vi.fn(async (path: string, name: string) => `${path}/${name}`)
  runtime.ctx.provide('uiWorkspace', { listDirectory, createDirectory } as never)
  return { runtime, listDirectory, createDirectory }
}

async function readInjected(runtime: SlotTestRuntime): Promise<unknown> {
  await runtime.mount({ inject: [...inject], apply })
  await runtime.root.declare({}, () => null)
  runtime.renderRoot()
  return runtime.factoryOf('directory.browser.web').inject
}

function owner(overrides: Partial<DirectoryFlowOwnerProps> = {}): DirectoryFlowOwnerProps {
  return {
    open: true, busy: false,
    onPicked: vi.fn(), onCancel: vi.fn(), onError: vi.fn(),
    ...overrides,
  }
}

// Every fixture carries the framework's standard props the slot renderer
// attaches to each entry; the flow components read none of them, so the
// snapshots stay empty.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

function standardProps(): GlobalStandardProps {
  return {
    ...allowAllAccess,
    ...responsiveHooks(),
    ...themeHooks(),
    useContextMenu: contextMenuHook(),
    usePanelInfo: selector => selector({ activePanelId: null }),
    useSessions: bindSnapshotSelector(createSnapshotStore<SessionListState>({
      ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
    })),
    useSessionStatus: bindSnapshotSelector(createSnapshotStore<SessionStatusSnapshot>(new Map())),
    useSessionRetainInfo: () => undefined,
    useResource,
    useWorkspaces: bindSnapshotSelector(createSnapshotStore<WorkspaceSnapshot>({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    })),
  }
}

/**
 * The framework-wired props a slot entry adds to the owner conversation:
 * the bound remote-occupancy selector hook and the narrowed renderSlot.
 * `remoteOwners` collects the owner share each renderSlot call passed, so a
 * spec can assert the remote occupant's contract verbatim.
 */
function slotProps<C extends typeof BrowseDirectoryFlowHero | typeof BrowseDirectoryFlowSidebar>(overrides: {
  occupied?: boolean
  renderSlot?: (share: RemoteFlowOwnerProps) => ReactNode
} = {}): Pick<ComponentProps<C>, 'useRemoteFlow' | 'renderSlot' | 'useStore' | 'actions'> & { remoteOwners: RemoteFlowOwnerProps[] } {
  const preference = createPickerPreferenceStore().create()
  const remoteOwners: RemoteFlowOwnerProps[] = []
  const renderSlot = ((_key: string, share: RemoteFlowOwnerProps): ReactNode => {
    remoteOwners.push(share)
    return overrides.renderSlot?.(share) ?? null
  }) as ComponentProps<C>['renderSlot']
  const useRemoteFlow = (<S,>(selector: (snapshot: boolean) => S): S =>
    selector(overrides.occupied ?? false))
  return { useRemoteFlow, renderSlot, remoteOwners, useStore: bindSnapshotSelector(preference), actions: preference.actions }
}
/** Echo translator for rendering the generic dialog definition directly. */
const echoT = ((key: string) => key) as Parameters<typeof DirectoryBrowserDialog>[0]['t']

/** Echo translator that renders interpolation parameters visibly. */
const templateT = ((key: string, params?: Record<string, unknown>) => (params === undefined ? key : `${key}:${String(params.name)}`)) as Parameters<typeof DirectoryBrowserDialog>[0]['t']

describe('directory-picker-browse client half', () => {
  it('declares the services it drives', () => {
    expect(inject).toEqual(['slots', 'uiWorkspace', 'locale'])
  })

  it('registers its Factory definition with no hole declared and no backend mounted, and leaves with its fiber', async () => {
    const b = await bench()
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(b.slots.snapshot(FACTORY)).toMatchObject([{ type: 'factory', name: 'directory.browser.web', scope: 'root', children: [] }])
    expect(b.slots.snapshot(DIALOG_FACTORY)).toMatchObject([{ type: 'factory', name: 'directory.browser.dialog', scope: 'root', children: [] }])
    // Registry-contribution disposal proof: the fiber going down withdraws the definition.
    await fiber.dispose()
    expect(b.slots.snapshot(FACTORY)).toEqual([])
    expect(b.slots.snapshot(DIALOG_FACTORY)).toEqual([])
    await b.ctx.fiber.dispose()
  })

  it('declares a distinct remote child hole inside each flow entry, released with its fiber', async () => {
    const b = await bench()
    b.declare()
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    for (const hole of REMOTE_HOLES) {
      const dispose = b.slots.register({ name: hole } as never, () => null)
      expect(b.slots.entries(hole)).toHaveLength(1)
      dispose()
    }
    await fiber.dispose()
    for (const hole of REMOTE_HOLES) {
      expect(() => b.slots.register({ name: hole } as never, () => null)).toThrow()
    }
  })

  it('fails loudly instead of deduplicating a duplicate package row', async () => {
    const b = await bench()
    const first = b.ctx.plugin({ inject: [...inject], apply })
    await first.await()
    const duplicate = b.ctx.plugin({ inject: [...inject], apply })
    // The dictionary namespace is the first contribution a second row collides with.
    await expect(duplicate.await()).rejects.toThrow(/already has/)
    expect(b.slots.snapshot(FACTORY)).toHaveLength(1)
    await first.dispose()
    await b.ctx.fiber.dispose()
  })

  it('registers no dictionary when a rival already owns the namespace en slot', async () => {
    const b = await bench()
    const locale = b.ctx.get('locale') as LocaleRuntime
    const disposeRival = locale.register('directory-browser', 'en', { 'browser.title': 'rival' })
    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => { rejections.push(reason) }
    // cordis re-raises the apply throw as a late rejection (installFailLoud's contract).
    process.on('unhandledRejection', onUnhandled)
    try {
      const fiber = b.ctx.plugin({ inject: [...inject], apply })
      await expect(fiber.await()).rejects.toThrow(/already has locale/)
      expect(b.slots.snapshot(FACTORY)).toEqual([])
      // The dictionary registration lands as one call and leaves nothing
      // behind: once the rival leaves, a fresh registrant owns the namespace.
      disposeRival()
      const disposeZh = locale.register('directory-browser', 'zh', { 'browser.title': '空闲' })
      disposeZh()
    } finally {
      await new Promise(resolve => setTimeout(resolve, 0))
      process.off('unhandledRejection', onUnhandled)
      await b.ctx.fiber.dispose()
    }
  })

  it('registers the dialog dictionaries and binds this package namespace', async () => {
    const { runtime } = await runtimeBench()
    const injected = (await readInjected(runtime)) as () => { t: (key: string) => string }
    const { t } = injected()
    // zh is the shipped default locale.
    expect(t('browser.title')).toBe('选择工作区文件夹')
    expect(t('browser.newFolder')).toBe('新建文件夹')
    expect(t('browser.showHidden')).toBe('显示隐藏文件')
    expect(t('browser.tabLocal')).toBe('本机')
    expect(t('browser.tabRemote')).toBe('远程连接')
  })

  it('shares the Windows preference across entry points and injects only an available Windows chooser', async () => {
    const pickWorkspaceDirectory = vi.fn(async () => 'D:\\project')
    vi.stubGlobal('shell', { platform: 'win32', pickWorkspaceDirectory })
    const b = await bench()
    b.declare()
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const hero = b.slots.entries(HOLES[0])[0]!
    const sidebar = b.slots.entries(HOLES[1])[0]!
    const injected = (hero.inject as () => { pickNativeDirectory: (options: { title: string }) => Promise<string | null> })()
    await expect(injected.pickNativeDirectory({ title: 'Choose directory' })).resolves.toBe('D:\\project')
    expect(pickWorkspaceDirectory).toHaveBeenCalledExactlyOnceWith({ title: 'Choose directory' })
    expect(hero.store).toBe(sidebar.store)
    await fiber.dispose()
  })

  it('drives the Host browse calls through its injected face', async () => {
    const { runtime, listDirectory, createDirectory } = await runtimeBench()
    const injected = (await readInjected(runtime)) as () => {
      listDirectory: (path?: string) => Promise<DirectoryListing>
      createDirectory: (path: string, name: string) => Promise<string>
    }
    const face = injected()
    await expect(face.listDirectory()).resolves.toBe(homeListing)
    await expect(face.createDirectory(HOME, 'fresh')).resolves.toBe(`${HOME}/fresh`)
    expect(listDirectory).toHaveBeenCalledOnce()
    expect(createDirectory).toHaveBeenCalledWith(HOME, 'fresh')
  })

  it('adapts the owner conversation onto the dialog: confirm picks, dismissal cancels', async () => {
    const props = owner()
    const listDirectory = vi.fn(async (): Promise<DirectoryListing> => homeListing)
    const t = (key: string, params?: Record<string, unknown>): string => (params === undefined ? key : `${key}:${String(params.name)}`)
    render(
      <BrowseDirectoryFlowHero
        {...props}
        {...standardProps()}
        {...slotProps<typeof BrowseDirectoryFlowHero>()}
        listDirectory={listDirectory}
        createDirectory={vi.fn(async () => '')}
        t={t}
      />,
    )
    // The dialog opened at home; its confirm (browser.open) adopts the listed level.
    const openButton = screen.getByRole<HTMLButtonElement>('button', { name: 'browser.open' })
    await waitFor(() => { expect(openButton.disabled).toBe(false) })
    // The namespace's copy reaches the dialog, including the templated line of the create dialog.
    fireEvent.click(screen.getByRole('button', { name: 'browser.newFolder' }))
    expect(screen.getByText('browser.createIn:browser.home')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'browser.cancel' }).at(-1)!)
    fireEvent.click(openButton)
    expect(props.onPicked).toHaveBeenCalledWith(HOME)
    fireEvent.click(screen.getByRole('button', { name: 'browser.cancel' }))
    expect(props.onCancel).toHaveBeenCalled()
    expect(props.onError).not.toHaveBeenCalled()
  })

  it('shows no tab strip while the remote hole is unoccupied', async () => {
    const slots = slotProps<typeof BrowseDirectoryFlowSidebar>({ occupied: false })
    render(
      <BrowseDirectoryFlowSidebar
        {...owner()}
        {...standardProps()}
        {...slots}
        listDirectory={vi.fn(async () => homeListing)}
        createDirectory={vi.fn(async () => '')}
        t={key => key}
      />,
    )
    await waitFor(() => { expect(screen.getByRole('button', { name: 'browser.open' })).toBeTruthy() })
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(slots.remoteOwners).toEqual([])
  })

  it('shows the local/remote strip while occupied and feeds the occupant the owner share', async () => {
    const props = owner()
    const slots = slotProps<typeof BrowseDirectoryFlowHero>({
      occupied: true,
      renderSlot: share => (
        <div data-testid="remote-pane">
          {`open:${String(share.open)} active:${String(share.active)} busy:${String(share.busy)}`}
          <button onClick={() => { share.onPicked('/mirror/ws') }}>remote-pick</button>
        </div>
      ),
    })
    const flow = (flowProps: DirectoryFlowOwnerProps) => (
      <BrowseDirectoryFlowHero
        {...flowProps}
        {...standardProps()}
        {...slots}
        listDirectory={vi.fn(async () => homeListing)}
        createDirectory={vi.fn(async () => '')}
        t={key => key}
      />
    )
    const view = render(flow(props))
    // The strip renders with local selected; the remote pane stays unmounted
    // until first visited (lazy: an SSH occupant must not connect unseen).
    expect(screen.getByRole('tablist')).toBeTruthy()
    expect(screen.queryByTestId('remote-pane')).toBeNull()
    const localTab = screen.getByRole('tab', { name: 'browser.tabLocal' })
    const remoteTab = screen.getByRole('tab', { name: 'browser.tabRemote' })
    expect(localTab.getAttribute('aria-selected')).toBe('true')
    expect(remoteTab.getAttribute('aria-selected')).toBe('false')

    fireEvent.click(remoteTab)
    const pane = screen.getByTestId('remote-pane')
    expect(pane.textContent).toContain('open:true active:true busy:false')
    // The remote pick carries the owner conversation verbatim.
    fireEvent.click(screen.getByRole('button', { name: 'remote-pick' }))
    expect(props.onPicked).toHaveBeenCalledWith('/mirror/ws')
    // A busy flip mid-interaction reaches the occupant through the share.
    view.rerender(flow(owner({ ...props, busy: true })))
    expect(pane.textContent).toContain('busy:true')

    // Switching back hides the pane but keeps it mounted (occupant state
    // survives): active flips to false on the SAME mounted element. (Tabs
    // disable while busy, so the flip is withdrawn first.)
    view.rerender(flow(props))
    fireEvent.click(localTab)
    expect(pane.isConnected).toBe(true)
    expect(pane.textContent).toContain('active:false')
    expect(screen.getByRole('button', { name: 'browser.open' })).toBeTruthy()
  })

  it('keeps the remote occupant mounted (hidden) while the dialog is closed', () => {
    const slots = slotProps<typeof BrowseDirectoryFlowHero>({
      occupied: true,
      renderSlot: share => <span data-testid="remote-pane">{`open:${String(share.open)}`}</span>,
    })
    const flow = (open: boolean) => (
      <BrowseDirectoryFlowHero
        {...owner({ open })}
        {...standardProps()}
        {...slots}
        listDirectory={vi.fn(async () => homeListing)}
        createDirectory={vi.fn(async () => '')}
        t={key => key}
      />
    )
    const view = render(flow(true))
    fireEvent.click(screen.getByRole('tab', { name: 'browser.tabRemote' }))
    expect(screen.getByTestId('remote-pane').isConnected).toBe(true)
    // Closing withdraws the request but does not unmount the occupant: its
    // share flips to open:false on the same mounted element.
    view.rerender(flow(false))
    const pane = screen.getByTestId('remote-pane')
    expect(pane.isConnected).toBe(true)
    expect(pane.textContent).toBe('open:false')
  })

  it('renders nothing while the flow is closed and the remote hole was never visited', () => {
    const view = render(
      <BrowseDirectoryFlowHero
        {...owner({ open: false })}
        {...standardProps()}
        {...slotProps<typeof BrowseDirectoryFlowHero>({ occupied: true })}
        listDirectory={vi.fn(async () => homeListing)}
        createDirectory={vi.fn(async () => '')}
        t={key => key}
      />,
    )
    expect(view.container.innerHTML).toBe('')
  })

  it('injects its namespace translator into the reusable directory.browser.dialog Factory', async () => {
    const { runtime } = await runtimeBench()
    await runtime.mount({ inject: [...inject], apply })
    await runtime.root.declare({}, () => null)
    runtime.renderRoot()
    const injected = runtime.factoryOf('directory.browser.dialog').inject as () => { t: (key: string) => string }
    expect(injected().t('browser.title')).toBe('选择工作区文件夹')
  })

  it('serves an owner with its own listing source, without offering folder creation it did not supply', async () => {
    const listDirectory = vi.fn(async (): Promise<DirectoryListing> => homeListing)
    const onOpen = vi.fn()
    const onClose = vi.fn()
    render(
      <DirectoryBrowserDialog
        open
        busy={false}
        listDirectory={listDirectory}
        onOpen={onOpen}
        onClose={onClose}
        t={echoT}
      />,
    )
    const openButton = screen.getByRole<HTMLButtonElement>('button', { name: 'browser.open' })
    await waitFor(() => { expect(openButton.disabled).toBe(false) })
    expect(listDirectory).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'browser.newFolder' })).toBeNull()
    fireEvent.click(openButton)
    expect(onOpen).toHaveBeenCalledWith(HOME)
    fireEvent.click(screen.getByRole('button', { name: 'browser.cancel' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('offers folder creation to a generic owner that supplies the create call', async () => {
    render(
      <DirectoryBrowserDialog
        open
        busy={false}
        listDirectory={vi.fn(async (): Promise<DirectoryListing> => homeListing)}
        createDirectory={vi.fn(async (path: string, name: string) => `${path}/${name}`)}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        t={templateT}
      />,
    )
    const newFolder = screen.getByRole('button', { name: 'browser.newFolder' })
    await waitFor(() => { expect((newFolder as HTMLButtonElement).disabled).toBe(false) })
    fireEvent.click(newFolder)
    expect(screen.getByText('browser.createIn:browser.home')).toBeTruthy()
  })
})

describe('directory-picker-browse node half', () => {
  it('the node apply is an inert loader seat', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})
