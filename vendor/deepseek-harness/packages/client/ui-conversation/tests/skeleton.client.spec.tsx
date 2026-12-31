import { createComposerFileIntake } from '../src/client/input/file-intake.ts'
// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps, PropsRuntime, SessionMaybeStandardProps, SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createContext, useContext, type ComponentProps, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, makeTranslate, RemoteError, sessionSnapshot as sessionFixture,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { EMPTY_CONVERSATION_SNAPSHOT } from '../src/client/contract/snapshot.ts'
import type { ConversationSnapshot } from '../src/client/contract/snapshot.ts'
import { createConversationStore } from '../src/client/stores.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { en, zh } from '../src/client/locales.ts'
import { ConversationContent } from '../src/client/skeleton/ConversationContent.tsx'
import { ConversationHeader } from '../src/client/skeleton/ConversationHeader.tsx'
import { ConversationMainPanel } from '../src/client/skeleton/ConversationMainPanel.tsx'
import { ConversationSession, ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import { conversationPhase } from '../src/client/contract/snapshot.ts'
import { HeroShell } from '../src/client/skeleton/EmptyHero.tsx'
import './control-row-dom.ts'
import { InputBar } from '../src/client/skeleton/InputBar.tsx'
import type { InputBarProps } from '../src/client/skeleton/InputBar.tsx'
import type {
  ComposerBarOwnerProps, ConversationContentInputProps, ConversationContentProps,
  WorkspaceSelectedHandler, WorkspaceSessionAdopter,
  ConversationHeaderLineageOwnerProps, ConversationSessionHeaderSlotProps, ConversationSessionSlotProps, ConversationSlotProps,
  ConversationViewActionsOwnerProps, ConversationViewsProps, HeroFrameOwnerProps,
} from '../src/client/contract/slots.ts'
import type { ViewTab } from '../src/client/contract/views.ts'
import { DEFAULT_COMPOSER_BEAM_STYLE, DEFAULT_TYPING_FX_STYLE } from '../src/submission-settings.ts'

const rootCss = readFileSync(resolve(process.cwd(), 'packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css'), 'utf8')

// Every session-scope fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

const unusedView = (): never => { throw new Error('view hook is not consumed by this skeleton fixture') }

const FactoryViewsTestContext = createContext<ConversationViewsProps | undefined>(undefined)

function StableConversationViews() {
  const props = useContext(FactoryViewsTestContext)
  if (props === undefined) throw new Error('Factory views test context is missing')
  return <>{props.renderSlot('conversation.session', {})}</>
}

// jsdom implements no Range geometry (Lexical's scroll-into-view measures the
// caret with one once the surface is genuinely contenteditable).
Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})


function fakeWiring(readSession: () => SessionSnapshot) {
  const sink = vi.fn(() => Promise.resolve({ kind: 'success' as const }))
  const shell = new SessionInputShell({
    actx: {} as Context,
    defaultSink: sink,
    submissionState: () => {
      const { blank, running } = readSession()
      return { runMode: 'default', running, newSession: blank }
    },
    commandAttachments: {
      serialize: () => Promise.resolve([]),
      release: () => {},
      unsupportedNotice: (token: string) => `${token.trim()} attachments-unsupported`,
    },
  })
  return { wiring: shell, sink, shell }
}

/** jsdom has no ResizeObserver; the root publishes its width and the composer
 * seat its height through one. Observed targets are recorded so a case can
 * fire the callback against a chosen element. */
const resizeObservers: { callback: ResizeObserverCallback; targets: Element[] }[] = []
class ResizeObserverStub {
  targets: Element[] = []
  constructor(callback: ResizeObserverCallback) {
    resizeObservers.push({ callback, targets: this.targets })
  }

  observe(target: Element): void { this.targets.push(target) }
  unobserve(target: Element): void {
    const index = this.targets.indexOf(target)
    if (index >= 0) this.targets.splice(index, 1)
  }
  disconnect(): void { this.targets.length = 0 }
}

/** Fires every recorded observer whose target list includes the element. */
function fireResize(el: Element, inlineSize = 0, blockSize = 0): void {
  const size = [{ inlineSize, blockSize }]
  const change: ResizeObserverEntry = {
    target: el, contentRect: new DOMRectReadOnly(0, 0, inlineSize, blockSize),
    borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
  }
  for (const entry of resizeObservers) {
    if (entry.targets.includes(el)) entry.callback([change], undefined as never)
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resizeObservers.length = 0
})
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

const t: ConversationContentProps['t'] = makeTranslate(zh, commonZh)

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const SID = sid('s1')

type SessionSlotProps = ConversationSessionSlotProps

function workspace(id = 'w1'): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/projects/${id}`, title: id, sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** Host scratch cwd advertised by the Workspace baseline (no-directory tasks live there). */
const SCRATCH = '/dsh-home/no-workspace'
const workspaceState = (items: readonly WorkspaceView[]): WorkspaceSnapshot => ({
  items, archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: SCRATCH, state: 'idle', phase: 'ready', error: null,
})

function sessionSnapshotOf(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return { ...sessionFixture(SID), ...overrides }
}

function mount(
  snapshot: SessionSnapshot,
  workspaceRows: WorkspaceView[] = [{ ...workspace('one'), sessionIds: [SID] }],
  retargetWorkspace = vi.fn<WorkspaceSelectedHandler>(async () => {}),
  options: {
    /** Explicit undefined exercises the shell before a Session is selected. */
    sessionId?: SessionId | undefined
    /** When true, mimic overlay:true chain siblings (hidden fallback + takeover). */
    overlayTakeover?: boolean
    /** The session list summary's `blank` flag — independent of the snapshot's. */
    summaryBlank?: boolean
    /** Persistent plugin-owned presentation metadata from the session list. */
    summaryPresentation?: SessionSummary['presentation']
    /** Drop the session's summary row entirely (a session the list has not caught up with). */
    omitSummaryRow?: boolean
    /** Classify the selected child as a subagent or side conversation instead of an ordinary fork. */
    summaryOrigin?: 'subagent' | 'side'
    /** Insert a first-level subagent between the root and selected child. */
    nestedSubagent?: boolean
    /** A composer block another plugin raised for this session. */
    composerBlock?: { reason: string }
    /** Mutable view ledger used by registration-order regressions. */
    viewTabs?: ViewTab[]
    /** Hide the Chat/Trajectory tablist while keeping views.list intact. */
    viewTabsChrome?: boolean
    /** The selected session's list-summary cwd (defaults to the fixture Workspace path). */
    summaryCwd?: string
    /** The selected session's backend metadata (`local` | `cloud`). */
    summaryBackend?: SessionSummary['backend']
    /** No-directory pick callback injected by apply. */
    selectNoDirectory?: () => Promise<void>
    /** Draft-carrying open injected by apply. */
    openWithDraft?: (sessionId: SessionId) => void
    /** Persisted ids of unpinned View tabs. */
    unpinnedViews?: readonly string[]
    /** Whether the View actions list has registrations. */
    entryActions?: boolean
    /** Isolate header capability checks from the composer's required layout observers. */
    headerOnly?: boolean
    /** Enable the tabbed workspace header. */
    desktopTabs?: boolean
    /** Initial layout chrome snapshot for rightbar/terminal toggles. */
    layoutChrome?: { rightbarShown: boolean; terminalDrawerOpen: boolean }
    renderDesktopTrailing?: () => ReactNode
    /** Optional mount container (e.g. a persistent `[data-dsh-frame-region="center"]`). */
    container?: HTMLElement
  } = {},
) {
  const sessionId = 'sessionId' in options ? options.sessionId : SID
  const activeId = sessionId ?? SID
  const root = sid('root')
  const parent = sid('parent')
  const rootRow = { id: root, displayTitle: 'Root', running: false, retainedBy: {}, blank: false, updatedAt: 1 }
  const parentRow = {
    id: parent, displayTitle: 'Parent', parentId: root, origin: 'subagent' as const,
    running: false, retainedBy: {}, blank: false, updatedAt: 2,
  }
  const summaryTitle = options.summaryPresentation?.title ?? 'Child'
  const childRow = {
    id: activeId, displayTitle: summaryTitle, parentId: options.nestedSubagent === true ? parent : root,
    cwd: options.summaryCwd ?? '/projects/one', running: false, blank: options.summaryBlank ?? false, updatedAt: 3,
    retainedBy: { mainView: 1 },
    ...(options.summaryBackend === undefined ? {} : { backend: options.summaryBackend }),
    ...(options.summaryOrigin === undefined ? {} : { origin: options.summaryOrigin }),
    ...(options.summaryPresentation === undefined ? {} : {
      title: summaryTitle,
      presentation: options.summaryPresentation,
    }),
  }
  const listed = options.omitSummaryRow !== true
  const sessions = createSnapshotStore<SessionListState>({
    ids: listed
      ? [root, ...options.nestedSubagent === true ? [parent] : [], activeId]
      : [root],
    byId: {
      [root]: rootRow,
      ...listed && options.nestedSubagent === true && { [parent]: parentRow },
      ...listed && { [activeId]: childRow },
    },
    phase: 'ready', projectionsBySession: {},
  })
  const workspaces = createSnapshotStore<WorkspaceSnapshot>(workspaceState(workspaceRows))
  const session = createSnapshotStore<SessionSnapshot>(snapshot)
  const useSession = bindSnapshotSelector(session)
  const conversation = createSnapshotStore<ConversationSnapshot>(EMPTY_CONVERSATION_SNAPSHOT)
  const useConversation = bindSnapshotSelector(conversation)
  const useSessionStatus = bindSnapshotSelector(
    createSnapshotStore<SessionStatusSnapshot>(new Map()),
  )
  const store = createConversationStore().create()
  store.actions.setDraft('ordinary draft')
  const { wiring, sink } = fakeWiring(() => session.getSnapshot())
  wiring.setDraft(store.store.getSnapshot().draft)
  const useInput = bindSnapshotSelector(wiring.state)
  const inputActions = wiring.actions
  const stop = vi.fn()
  const open = vi.fn()
  const slotCalls: string[] = []
  const composerSlotCalls: string[] = []
  const frameOwners: HeroFrameOwnerProps[] = []
  const headerFactory = vi.fn<ConversationSlotProps['renderFactorySlot']>(() => null)
  const lineageOwners: ConversationHeaderLineageOwnerProps[] = []
  let sessionBodyChainOwner: unknown
  const viewTabs = options.viewTabs ?? [
    { id: 'chat', label: "Session" },
    { id: 'trajectory', label: 'Trajectory' },
  ]
  const useConversationViews: SessionSlotProps['useConversationViews'] = selector => selector(viewTabs)
  /** Owner share handed to the two composer tool-row seats, per render. */
  const seatOwners: { key: string; owner: unknown }[] = []
  const dockOwners: unknown[] = []
  let pickerOwner: unknown
  let heroOptionsOwner: unknown
  let actionsOwner: ConversationViewActionsOwnerProps | undefined
  const setPinned = vi.fn<(id: string, pinned: boolean) => void>()
  const shellModeStore = options.desktopTabs !== undefined
    ? createSnapshotStore({ mode: options.desktopTabs ? 'tabs' as const : 'classic' as const, capable: true, desktopTabs: options.desktopTabs })
    : undefined
  const layoutChromeStore = options.layoutChrome !== undefined
    ? createSnapshotStore(options.layoutChrome)
    : undefined
  const renderSlot = ((key: string, owner: object, opts?: { only?: string; fallback?: ReactNode; children?: ReactNode }) => {
    slotCalls.push(key)
    if (key === 'conversation.input.dock') dockOwners.push(owner)
    if (key === 'conversation.input.model' || key === 'conversation.input.plan'
      || key === 'conversation.input.managed') {
      seatOwners.push({ key, owner })
    }
    if (key === 'conversation.hero.workspace') { pickerOwner = owner; return null }
    if (key === 'conversation.hero.frame') {
      frameOwners.push(owner as HeroFrameOwnerProps)
      return <div data-testid="hero-frame">{opts?.children}</div>
    }
    if (key === 'conversation.hero.options') heroOptionsOwner = owner
    if (key === 'conversation.session.header.views.actions') {
      actionsOwner = owner as ConversationViewActionsOwnerProps
      return <button type="button" role="menuitem" onClick={actionsOwner.onDismiss}>Header view action</button>
    }
    if (key === 'conversation.session.header.lineage') {
      lineageOwners.push(owner as ConversationHeaderLineageOwnerProps)
      return opts?.fallback ?? null
    }
    if (key === 'conversation.header') {
      return <ConversationHeader {...runtimeProps} renderSlot={renderSlot as never} />
    }
    if (key === 'conversation.session.header') {
      return (
        <ConversationSessionHeader
          hideChrome={(owner as Pick<ConversationSessionHeaderSlotProps, 'hideChrome'>).hideChrome}
          sessionId={activeId}
          SessionProvider={({ children }) => children}
          useSession={useSession}
          useConversation={useConversation}
          useChat={unusedView}
          useTrajectory={unusedView}
          useConversationViews={useConversationViews}
          useEntryPins={selector => selector(options.unpinnedViews ?? [])}
          useEntryActions={selector => selector(options.entryActions ?? false)}
          setPinned={setPinned}
          useSessions={props.useSessions}
          usePanelInfo={props.usePanelInfo}
          useContextMenu={contextMenuHook()} {...responsiveHooks()} {...themeHooks()} useResource={useResource}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={props.useWorkspaces}
          {...allowAllAccess}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          useStore={bindSnapshotSelector(store)}
          actions={store.actions}
          renderSlot={renderSlot as never}
          renderFactorySlot={headerFactory}
          useViewTabs={sel => sel(options.viewTabsChrome !== false)}
          open={open}
          selectView={(view) => { store.actions.setView(view) }}
          t={t}
          {...(shellModeStore === undefined ? {} : { useShellMode: bindSnapshotSelector(shellModeStore) })}
          {...(layoutChromeStore === undefined ? {} : { useLayoutChrome: bindSnapshotSelector(layoutChromeStore) })}
          {...(options.renderDesktopTrailing === undefined ? {} : { renderDesktopTrailing: options.renderDesktopTrailing })}
        />
      )
    }
    if (key === 'conversation.session') {
      return (
        <ConversationSession
          sessionId={activeId}
          SessionProvider={({ children }) => children}
          useSession={useSession}
          useConversation={useConversation}
          useConversationViews={useConversationViews}
          useInspectCall={selector => selector(undefined)}
          useInspectRequest={selector => selector(undefined)}
          useSessions={props.useSessions}
          usePanelInfo={props.usePanelInfo}
          useContextMenu={contextMenuHook()} {...responsiveHooks()} {...themeHooks()} useResource={useResource}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={props.useWorkspaces}
          {...allowAllAccess}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          useStore={bindSnapshotSelector(store)}
          actions={store.actions}
          renderSlot={renderSlot as never}
          renderSlotChain={renderSessionSlotChain}
          bindDraftPersistence={write => wiring.bindDraftPersistence(write)}
          openView={(view, focus) => { store.actions.openView(view, focus) }}
        />
      )
    }
    if (key === 'conversation.composer.bar') {
      // The real entry, mounted the way the outlet composes it: standard kit
      // (shared with the root's props below) + this entry's inject + owner.
      const bar = owner as ComposerBarOwnerProps
      return (
        <InputBar
          sessionId={activeId}
          SessionProvider={({ children }) => children}
          useContextMenu={contextMenuHook()} {...responsiveHooks()} {...themeHooks()} useResource={useResource}
          useSession={useSession}
          useConversation={useConversation}
          useSessions={props.useSessions}
          usePanelInfo={props.usePanelInfo}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={props.useWorkspaces}
          {...allowAllAccess}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          keyboard={wiring}
          addFiles={() => null}
          useFileUploads={bindSnapshotSelector(createSnapshotStore({}))}
          retryFileUpload={undefined}
          registerFileIntake={createComposerFileIntake()}
          removeAttachment={() => {}}
          resolveDraftAttachments={() => []}
          toggleCommandMenu={vi.fn()}
          useBusyEnter={bindSnapshotSelector(createSnapshotStore<'queue' | 'steer'>('queue'))}
          requestNextPrompt={undefined}
          useNextPrompt={sel => sel(true)}
          useStopShortcut={bindSnapshotSelector(createSnapshotStore<readonly string[]>([]))}
          useNotices={bindSnapshotSelector(wiring.notices)}
          useLexicon={bindSnapshotSelector(wiring.lexicon)}
          useMenuLauncher={bindSnapshotSelector(createSnapshotStore<string | null>(null))}
          useComposerBeam={sel => sel(false)}
          useComposerBeamStyle={sel => sel(DEFAULT_COMPOSER_BEAM_STYLE)}
          useTypingFx={sel => sel(false)}
          useTypingFxStyle={sel => sel(DEFAULT_TYPING_FX_STYLE)}
          useComposerResize={sel => sel(false)}
          useComposerResizeHeight={sel => sel(null)}
          useComposerResizeWidth={sel => sel(null)}
          setComposerResizeSize={() => {}}
          stop={stop}
          retry={undefined}
          t={t}
          renderSlotChain={(_key, _owner, options) => options?.fallback}
          renderSlot={((key: string, seatOwner: object) => {
            composerSlotCalls.push(key)
            // The bar's own seats: recorded so a case can assert what share
            // each tool-row control received.
            seatOwners.push({ key, owner: seatOwner })
            return null
          }) as InputBarProps['renderSlot']}
          {...bar}
        />
      )
    }
    return <div data-testid={`view-${opts?.only ?? key}`} />
  }) as ConversationContentProps['renderSlot']
  const renderSessionSlotChain: ComponentProps<typeof ConversationSession>['renderSlotChain'] = (
    _key, owner, opts,
  ) => {
    sessionBodyChainOwner = owner
    return opts?.fallback ?? null
  }
  const renderSlotChain = ((_key, _owner, opts) => (
    options.overlayTakeover === true
      ? (
        <div data-slot="conversation.composer">
          <div data-testid="composer-takeover">TAKEOVER</div>
        </div>
      )
      : (opts?.fallback ?? null)
  )) as ConversationContentProps['renderSlotChain']
  const SessionProvider: SessionProviderComponent = ({ children }) => children
  const moveDraft = vi.fn<WorkspaceSessionAdopter>()
  const renderFactorySlot = ((_name: string, input: ConversationContentInputProps, factoryOptions?: {
    slots?: Record<string, (props: never) => ReactNode>
  }) => {
    if (options.headerOnly) return null
    const common: Omit<ConversationContentProps, keyof ConversationContentInputProps | 'useFactorySlot'> = {
      SessionProvider,
      useSession,
      useConversation,
      useSessions: bindSnapshotSelector(sessions),
      usePanelInfo: selector => selector({ activePanelId: null }),
      useContextMenu: contextMenuHook(),
      ...responsiveHooks(), ...themeHooks(),
      useResource,
      useSessionStatus,
      useSessionRetainInfo: () => undefined,
      useWorkspaces: bindSnapshotSelector(workspaces),
      ...allowAllAccess,
      useProjection: (() => undefined),
      useComposerBlock: select => select(options.composerBlock),
      useInput,
      inputActions,
      renderSlot,
      renderSlotChain,
      renderFactorySlot,
      moveDraft,
      selectNoDirectory: options.selectNoDirectory ?? vi.fn(async () => {}),
      openWithDraft: options.openWithDraft ?? vi.fn(),
      t,
    }
    const useFactorySlot = ((name: string, fallback: (props: never) => ReactNode) => (
      name === 'views' ? StableConversationViews : factoryOptions?.slots?.[name] ?? fallback
    )) as ConversationContentProps['useFactorySlot']
    return (
      <FactoryViewsTestContext.Provider value={common as unknown as ConversationViewsProps}>
        <ConversationContent {...({ ...common, ...runtimeProps, ...input, useFactorySlot })} />
      </FactoryViewsTestContext.Provider>
    )
  }) as ConversationSlotProps['renderFactorySlot']
  const runtimeProps: PropsRuntime<'main.conversation'> & Partial<SessionMaybeStandardProps> & {
    SessionProvider: SessionProviderComponent
  } = {
    usePanelInfo: selector => selector({ activePanelId: null }),
    sessionId,
    SessionProvider,
    openWorkspace: retargetWorkspace,
    useSession: sessionId === undefined ? () => undefined : useSession,
    useConversation: sessionId === undefined ? () => undefined : useConversation,
    useSessions: bindSnapshotSelector(sessions),
    useSessionStatus,
    useSessionRetainInfo: () => undefined,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks(),
    useResource,
    useWorkspaces: bindSnapshotSelector(workspaces),
    ...allowAllAccess,
    useProjection: (() => undefined),
    useInput,
    inputActions,
  }
  const props: ConversationSlotProps = { ...runtimeProps, renderSlot, renderFactorySlot }
  const view = render(<ConversationMainPanel {...props} />, options.container === undefined ? undefined : { container: options.container })
  return {
    view, store, wiring, sink, retargetWorkspace, moveDraft, session, conversation, slotCalls, composerSlotCalls,
    lineageOwners, seatOwners, dockOwners, open, workspaces, headerFactory, frameOwner: () => frameOwners.at(-1),
    pickerOwner: () => pickerOwner,
    heroOptionsOwner: () => heroOptionsOwner,
    sessionBodyChainOwner: () => sessionBodyChainOwner,
    setPinned,
    actionsOwner: () => {
      if (actionsOwner === undefined) throw new Error('View actions not rendered')
      return actionsOwner
    },
    rerender: (next?: Partial<ConversationSlotProps>) => {
      if (next && 'useInput' in next && next.useInput !== undefined) {
        runtimeProps.useInput = next.useInput
      }
      if (next && 'sessionId' in next) {
        runtimeProps.sessionId = next.sessionId
      }
      view.rerender(<ConversationMainPanel {...props} {...next} />)
    },
  }
}

describe('Hero chrome', () => {
  it('renders the English preview badge through the hero locale seat', () => {
    const renderSlot = vi.fn<(key: string, owner: object, opts?: { fallback?: ReactNode }) => ReactNode>(() => null)
    const view = render(<HeroShell t={makeTranslate(en, commonEn)} renderSlot={renderSlot as never} />)
    expect(view.getByText('Into the Unknown')).toBeTruthy()
    expect(view.getByText('Preview')).toBeTruthy()
    expect(renderSlot).toHaveBeenCalledOnce()
    expect(renderSlot.mock.calls[0]?.[0]).toBe('conversation.hero.brand.mark')
    // The occupant receives only the requested edge; it styles its own mark.
    expect(renderSlot.mock.calls[0]?.[1]).toEqual({ size: 34 })
    expect(renderSlot.mock.calls[0]?.[2]?.fallback).toBeTruthy()
  })

  it('shows an owner headline instead of the default headline and preview badge', () => {
    const view = render(<HeroShell t={makeTranslate(en, commonEn)} renderSlot={(() => null) as never} headline="Review demo #42" />)
    expect(view.getByText('Review demo #42')).toBeTruthy()
    expect(view.queryByText('Into the Unknown')).toBeNull()
    expect(view.queryByText('Preview')).toBeNull()
  })
})

describe('ConversationRoot resident composer', () => {
  it('keeps global header navigation without selecting a Session', () => {
    const b = mount(sessionSnapshotOf(), [], undefined, { sessionId: undefined })
    expect(b.view.container.querySelector('header')).not.toBeNull()
    expect(b.view.getByTestId('view-conversation.header.leading')).toBeTruthy()
    expect(b.slotCalls).not.toContain('conversation.session.header')
    expect(b.view.queryByRole('tablist')).toBeNull()
    expect(b.view.queryByTestId('view-conversation.session.header.corner')).toBeNull()
  })

  it('does not redispatch composer child slots for an unrelated Session publication', () => {
    const b = mount(sessionSnapshotOf())
    const childKeys = new Set([
      'conversation.input.overlay',
      'conversation.input.left',
      'conversation.input.right',
      'conversation.composer.dock',
    ])
    const dispatchCount = () => b.slotCalls.filter(key => childKeys.has(key)).length
    const before = dispatchCount()

    act(() => {
      const current = b.session.getSnapshot()
      b.session.set({ ...current, hasMore: !current.hasMore })
    })

    expect(dispatchCount()).toBe(before)
  })

  it('renders the composer inert with the blocker\u2019s own reason', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      composerBlock: { reason: 'select a model first' },
    })
    const box = b.view.getByRole('textbox')
    // One disabled composer with the blocker's placeholder, never a second
    // tree: the DOM survives the block being raised and cleared.
    expect(box.getAttribute('aria-disabled')).toBe('true')
    expect(box.getAttribute('data-placeholder')).toBe('select a model first')
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(b.sink).not.toHaveBeenCalled()

    // The model seat stays live. Locking it too would leave the composer
    // asking for the one thing it prevents — every block this contract has is
    // cleared by choosing a model.
    const seat = (key: string) => b.seatOwners.filter(call => call.key === key).at(-1)?.owner
    expect(seat('conversation.input.model')).toEqual({ locked: false })
    expect(seat('conversation.input.plan')).toEqual({ locked: true })
  })

  it('uses explicit managed presentation for the profile seat and hides independent chrome', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      summaryPresentation: { owner: 'plugin', title: 'Managed room', composer: 'managed' },
    })
    const seat = (key: string) => b.seatOwners.filter(call => call.key === key).at(-1)?.owner

    expect(b.view.getByRole('textbox').getAttribute('data-placeholder')).toBe('发送消息')
    expect(b.composerSlotCalls).toContain('conversation.input.managed')
    expect(b.seatOwners.some(call => call.key === 'conversation.input.model')).toBe(false)
    expect(b.seatOwners.some(call => call.key === 'conversation.input.plan')).toBe(false)
    expect(b.composerSlotCalls).not.toContain('conversation.composer.dock')
    expect(b.slotCalls).not.toContain('conversation.session.header.lineage')
    expect(b.slotCalls).not.toContain('conversation.session.header.actions')
    expect(b.slotCalls).not.toContain('conversation.session.header.utilities')
    expect(b.view.getByText('Managed room').tagName).toBe('SPAN')
    expect(b.view.queryByRole('tablist')).toBeNull()
    expect(b.view.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
    expect(b.view.getByRole('button', { name: '添加文件或调用指令' })).toBeTruthy()
    expect(seat('conversation.input.managed')).toEqual({ locked: false })
  })

  it('managed presentation ignores stale trajectory selection and renders the default view', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      summaryPresentation: { owner: 'plugin', title: 'Managed room', composer: 'managed' },
    })
    act(() => { b.store.actions.setView('trajectory') })

    expect(b.view.getByText('Managed room').tagName).toBe('SPAN')
    expect(b.view.getByTestId('view-chat')).toBeTruthy()
    expect(b.view.queryByTestId('view-trajectory')).toBeNull()
    expect(b.view.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
  })

  it('keeps the managed profile seat actionable while a model block is raised', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      composerBlock: { reason: 'select a model first' },
      summaryPresentation: { owner: 'plugin', title: 'Managed room', composer: 'managed' },
    })
    const seat = b.seatOwners.filter(call => call.key === 'conversation.input.managed').at(-1)?.owner
    expect(seat).toEqual({ locked: false })
  })

  it('lets the no-workspace posture win over a block', () => {
    // Picking a workspace is the earlier prerequisite; naming a model first
    // would send the user somewhere they cannot act yet.
    const b = mount(sessionSnapshotOf({ blank: true }), [], undefined, {
      summaryBlank: true,
      composerBlock: { reason: 'select a model first' },
    })
    const box = b.view.getByRole('textbox')
    expect(box.getAttribute('aria-disabled')).not.toBe('true')
    expect(box.getAttribute('contenteditable')).not.toBe('true')
    expect(box.getAttribute('aria-haspopup')).toBe('menu')
    expect(box.getAttribute('data-placeholder')).not.toBe('select a model first')
    const modelSeat = b.seatOwners.filter(call => call.key === 'conversation.input.model').at(-1)?.owner
    expect(modelSeat).toEqual({ locked: true })
  })

  it('keeps composer text in the machine, mirrors to the Conversation store, and submits through the sink', () => {
    const b = mount(sessionSnapshotOf())
    const box = b.view.getByRole('textbox')
    expect(b.wiring.snapshot.draft).toBe('ordinary draft')
    act(() => { b.wiring.setDraft('ordinary revised') })
    expect(b.store.store.getSnapshot().draft).toEqual({ text: 'ordinary revised', references: [] })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(b.sink).toHaveBeenCalledWith('ordinary revised', [], 'queue', expect.any(AbortSignal), expect.any(Function))
    expect(b.view.queryByRole('button', { name: 'Child' })).toBeNull()
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    expect(b.view.queryByText('Root')).toBeNull()
  })

  it('shows hierarchy only for subagents and opens their ordinary owner', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { summaryOrigin: 'subagent' })
    const root = b.view.getByRole('button', { name: 'Root' })
    expect(b.view.queryByRole('button', { name: 'Child' })).toBeNull()
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    fireEvent.click(root)
    expect(b.open).toHaveBeenCalledWith(sid('root'))
  })

  it('leads a side conversation back to its source without the subagent lineage', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { summaryOrigin: 'side' })
    fireEvent.click(b.view.getByRole('button', { name: 'Root' }))
    expect(b.open).toHaveBeenCalledWith(sid('root'))
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    expect(b.lineageOwners.map(owner => owner.lineageSessionId)).toEqual([SID])
  })

  it('keeps intermediate subagent breadcrumbs navigable and the current crumb read-only', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      summaryOrigin: 'subagent',
      nestedSubagent: true,
    })
    expect(b.view.getByRole('button', { name: 'Root' })).toBeTruthy()
    fireEvent.click(b.view.getByRole('button', { name: 'Parent' }))
    expect(b.open).toHaveBeenCalledWith(sid('parent'))
    expect(b.view.queryByRole('button', { name: 'Child' })).toBeNull()
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    expect(b.lineageOwners.slice(-2).map(owner => owner.lineageSessionId)).toEqual([
      sid('parent'),
      SID,
    ])
    expect(b.lineageOwners.at(-2)?.openTitle).toEqual(expect.any(Function))
    expect(b.lineageOwners.at(-1)?.openTitle).toBeUndefined()
  })

  it('active phase: fixed header outside the scrollport; viewport composer seat inside it', () => {
    const b = mount(sessionSnapshotOf())
    const host = b.view.container.querySelector('[data-conversation-scroll]')
    const seat = b.view.container.querySelector('[data-composer-seat]')
    const header = b.view.container.querySelector('header')
    const textarea = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
    expect(host).not.toBeNull()
    expect(seat).not.toBeNull()
    expect(header).not.toBeNull()
    expect(header?.querySelector('[data-dshd-caption="title"]')).not.toBeNull()
    expect(header?.querySelector('[data-dshd-caption="blank"]')).toBeNull()
    expect(b.sessionBodyChainOwner()).toMatchObject({
      sessionId: SID,
      presentation: undefined,
    })
    // Header is column chrome above the scrollport; the viewport composer seat sits beside the scrollport in the body.
    expect(host?.contains(header)).toBe(false)
    expect(host?.contains(seat)).toBe(false)
    expect(b.view.container.querySelector('[data-conversation-content]')?.contains(seat)).toBe(true)
    expect(seat?.contains(textarea)).toBe(true)
    expect(b.slotCalls).toContain('conversation.session.header.lineage')
    expect(b.slotCalls).toContain('conversation.header.leading')
    expect(b.slotCalls).toContain('conversation.session.header.actions')
    expect(b.slotCalls).toContain('conversation.session.header.utilities')
    expect(b.slotCalls).toContain('conversation.session.header.corner')
    expect(b.view.getByRole('tablist')).toBeTruthy()
    expect(b.view.getByRole('tab', { name: "Session" })).toBeTruthy()
    expect(b.view.getByRole('tab', { name: 'Trajectory' })).toBeTruthy()
  })

  it('uses the delivered border box in the same frame, without a synchronous composer measurement', () => {
    const heights = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
    const widths = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get')
    const b = mount(sessionSnapshotOf())
    const host = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
    const published = () => ['--dsh-composer-height', '--dsh-composer-live-height', '--dsh-composer-reserve']
      .map(name => host.style.getPropertyValue(name))
    expect(host.style.getPropertyValue('--dsh-composer-reserve')).toBe('')
    // The reserve is the transcript's floor: a frame later, the browser would already have clamped to the old one.
    fireResize(seat, 740, 132)
    expect(published()).toEqual(['132px', '132px', '132px'])
    fireResize(seat, 740, 151.8)
    expect(published()).toEqual(['152px', '152px', '152px'])
    expect(heights.mock.contexts).not.toContain(seat)
    expect(widths.mock.contexts).not.toContain(host)
  })

  it('viewport composer seat keeps resident composer outside the takeover chain slot', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { overlayTakeover: true })
    const seat = b.view.container.querySelector('[data-composer-seat]')
    const takeover = b.view.getByTestId('composer-takeover')
    const resident = b.view.container.querySelector('[data-composer-resident]')
    const chainSlot = b.view.container.querySelector('[data-slot="conversation.composer"]')
    expect(seat?.contains(takeover)).toBe(true)
    expect(seat?.contains(resident)).toBe(true)
    expect(chainSlot?.contains(resident)).toBe(false)
  })

  it('preserves transcript wheel scrolling over a viewport-anchored takeover', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { overlayTakeover: true })
    const host = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
    const scrollBy = vi.fn()
    host.scrollBy = scrollBy
    host.style.lineHeight = '20px'
    Object.defineProperty(host, 'clientHeight', { value: 400 })
    seat.style.position = 'absolute'
    const wheel = (deltaY: number, deltaMode = 0, ctrlKey = false) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, deltaMode, ctrlKey })
      seat.dispatchEvent(event)
      return event
    }
    expect(wheel(120).defaultPrevented).toBe(true)
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 120 })
    wheel(-2, WheelEvent.DOM_DELTA_LINE)
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -40 })
    wheel(1, WheelEvent.DOM_DELTA_PAGE)
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 400 })
    expect(wheel(120, 0, true).defaultPrevented).toBe(false)
    expect(scrollBy).toHaveBeenCalledTimes(3)
    seat.style.position = 'static'
    expect(wheel(120).defaultPrevented).toBe(false)
    expect(scrollBy).toHaveBeenCalledTimes(3)
  })

  it('leaves answer scrolling and contained takeover boundaries to the browser, and releases the listener', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { overlayTakeover: true })
    const host = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
    const scrollBy = vi.fn()
    host.scrollBy = scrollBy
    seat.style.position = 'absolute'
    const inner = document.createElement('div')
    inner.style.overflowY = 'auto'
    Object.defineProperties(inner, { clientHeight: { value: 40 }, scrollHeight: { value: 100 } })
    inner.scrollTop = 10
    seat.appendChild(inner)
    fireEvent.wheel(inner, { deltaY: 120 })
    expect(scrollBy).not.toHaveBeenCalled()
    inner.scrollTop = 60
    fireEvent.wheel(inner, { deltaY: 120 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 120 })
    inner.style.overscrollBehaviorY = 'contain'
    fireEvent.wheel(inner, { deltaY: 120 })
    expect(scrollBy).toHaveBeenCalledTimes(1)
    b.view.unmount()
    fireEvent.wheel(seat, { deltaY: 120 })
    expect(scrollBy).toHaveBeenCalledTimes(1)
  })

  it('hero phase: keeps sidebar controls accessible while hiding conversation chrome', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
    )
    // Hero chrome is present and the selected View slot remains absent.
    const host = b.view.container.querySelector('[data-conversation-scroll]')
    const header = b.view.container.querySelector('header[aria-hidden]')
    expect(host).not.toBeNull()
    expect(header?.getAttribute('aria-hidden')).toBe('true')
    expect(header?.querySelector('[data-dshd-caption="blank"]')).not.toBeNull()
    expect(header?.querySelector('[data-dshd-caption="title"]')).toBeNull()
    expect(b.view.getByTestId('view-conversation.session.header.corner')).toBeTruthy()
    expect(b.view.queryByRole('tablist')).toBeNull()
    expect(b.slotCalls).not.toContain('conversation.session.header.utilities')
    expect(b.headerFactory).not.toHaveBeenCalled()
    expect(b.slotCalls).not.toContain('conversation.session.header.actions')
    expect(b.view.getByText('探索未至之鲸')).toBeTruthy()
    expect(b.view.getByText('大肥鱼版')).toBeTruthy()
    expect(b.view.queryByTestId('view-chat')).toBeNull()
    // The same machine-backed textarea is live in the hero, and the
    // persistence mirror stays bound (ConversationSession mounts chrome-hidden
    // for blank sessions): hero typing reaches the Conversation store.
    const box = b.view.getByRole('textbox')
    expect(host?.contains(box)).toBe(false)
    expect(b.view.container.querySelector('[data-conversation-content]')?.contains(box)).toBe(true)
    act(() => { b.wiring.setDraft('draft in hero') })
    expect(b.store.store.getSnapshot().draft).toEqual({ text: 'draft in hero', references: [] })
    // Picker: open through the chip; a pick switches to the other
    // workspace's blank session (draft carry is apply-layer wiring).
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { open: boolean; onPick(id: WorkspaceId): void }
    expect(owner.open).toBe(true)
    act(() => { owner.onPick(wid('second')) })
    expect(b.retargetWorkspace).toHaveBeenCalledWith(wid('second'), b.moveDraft)
    expect(b.view.getByText('Selected Folder')).toBeTruthy()
  })

  it('returns to the Hero only when no other opening message is pending after a refusal', () => {
    const failed = sessionSnapshotOf({
      blank: false,
      promptAttempted: true,
      awaitingFirstTurn: true,
      promptError: {
        op: 'send',
        error: new RemoteError('session/agent-busy', 'busy', { reason: 'busy' }),
      },
    })

    expect(conversationPhase(failed, EMPTY_CONVERSATION_SNAPSHOT)).toBe('engaging')
    const b = mount(failed, undefined, undefined, { summaryBlank: true })
    const editor = b.view.getByRole('textbox')
    expect(b.view.container.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('active')
    expect(b.view.queryByText('探索未至之鲸')).toBeNull()

    act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptError: failed.promptError })) })
    expect(b.view.container.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('hero')
    expect(b.view.getByText('探索未至之鲸')).toBeTruthy()
    expect(b.view.getByRole('textbox')).toBe(editor)
  })

  it('settling phase: a summary that does not prove the session blank hides the composer while it opens', () => {
    const b = mount(sessionSnapshotOf({ blank: true, openState: 'loading' }))
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('settling')
    expect(b.view.queryByTestId('hero-headline')).toBeNull()
  })

  it('keeps a presentation-owned blank Session docked without changing blank lifecycle state', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      undefined,
      undefined,
      {
        summaryBlank: true,
        summaryPresentation: { owner: 'dshbot', title: 'Bot room' },
      },
    )
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('active')
    expect(b.view.queryByTestId('hero-headline')).toBeNull()
    expect(b.slotCalls).not.toContain('conversation.hero.workspace')
    expect(b.view.getByRole('textbox').getAttribute('aria-haspopup')).toBeNull()
    const header = b.view.container.querySelector('header')
    expect(header?.getAttribute('aria-hidden')).toBeNull()
    expect(header?.querySelector('[data-dshd-caption="title"]')).not.toBeNull()
    expect(b.view.getByText('Bot room')).toBeTruthy()
    expect(header?.querySelector('[data-dshd-caption="blank"]')).toBeNull()
    // Presentation ownership changes navigation chrome only; with no elected
    // body-chain occupant, the resident Conversation fallback remains visible.
    expect(b.view.queryByTestId('view-chat')).not.toBeNull()
    expect(b.view.container.querySelector('[data-plugin-session-canvas]')).not.toBeNull()
  })

  it('removes the ordinary blank canvas from flex layout when a plugin body owns the composer overlay', () => {
    expect(rootCss).toMatch(
      /\.scrollBody\[data-has-composer-overlay\]\s*>\s*:global\(\[data-plugin-session-canvas\]\)\s*\{\s*display:\s*none;/,
    )
  })

  it('settling phase: a session the list has no row for settles conservatively', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true, openState: 'loading' }),
      undefined,
      undefined,
      { omitSummaryRow: true },
    )
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('settling')
  })

  it('startup auto-selection: a summary-proven blank session opens straight into the hero', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true, openState: 'loading' }),
      undefined,
      undefined,
      { summaryBlank: true },
    )
    // The summary already proves the outcome, so the settling hide would only
    // blank the column for the history round-trip.
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('hero')
    expect(b.view.getByText('探索未至之鲸')).toBeTruthy()
    expect(b.view.getByRole('textbox')).toBeTruthy()
  })

  it('same textarea DOM node survives the hero → active flip into the sticky scrollport', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const frame = b.view.getByTestId('hero-frame')
    expect(b.frameOwner()).toEqual({ hero: true })
    expect(b.heroOptionsOwner()).toMatchObject({ hero: true })
    const before = b.view.getByRole('textbox')
    act(() => { b.wiring.setDraft('kept across flip') })
    // First message landed: content exists, phase leaves blank. Composer
    // already sat in the resident scrollport during hero, so the textarea
    // node and InputHub draft both survive.
    b.session.set(sessionSnapshotOf({ blank: false }))
    b.rerender()
    const after = b.view.getByRole('textbox')
    expect(after).toBe(before)
    expect(b.wiring.snapshot.draft).toBe('kept across flip')
    expect(b.store.store.getSnapshot().draft).toEqual({ text: 'kept across flip', references: [] })
    expect(b.view.container.querySelector('[data-conversation-scroll]')?.contains(after)).toBe(false)
    expect(b.view.container.querySelector('[data-conversation-content]')?.contains(after)).toBe(true)
    expect(b.view.queryByTestId('hero-headline')).toBeNull()
    // The frame wraps the scroll body in every phase, so leaving the home does not remount it.
    expect(b.view.getByTestId('hero-frame')).toBe(frame)
    expect(frame.contains(after)).toBe(true)
    expect(b.frameOwner()).toEqual({ hero: false })
    expect(b.heroOptionsOwner()).toMatchObject({ hero: false })
    expect(b.view.getByTestId('view-chat')).toBeTruthy()
  })

  it('starts first-send motion from the measured hero card and clears it on completion', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const input = b.view.getByRole('textbox')
    const card = b.view.container.querySelector<HTMLElement>('[data-composer-card]')!
    const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    let top = 400
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => ({
      top, bottom: top + 100, left: 0, right: 600, width: 600, height: 100,
      x: 0, y: top, toJSON: () => ({}),
    }))
    fireResize(scroller)
    top = 700
    act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptAttempted: true })) })
    const entering = b.view.container.querySelector<HTMLElement>('[data-composer-entering]')!
    expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('-300px')
    expect(b.view.getByRole('textbox')).toBe(input)
    fireEvent.animationEnd(card)
    expect(entering.hasAttribute('data-composer-entering')).toBe(true)
    fireEvent.animationEnd(entering)
    expect(entering.hasAttribute('data-composer-entering')).toBe(false)
    expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('')
    act(() => { b.session.set(sessionSnapshotOf({ blank: false, promptAttempted: true, running: true })) })
    expect(b.view.container.querySelector('[data-composer-entering]')).toBeNull()
  })

  it('starts at the latest draft position when only the centered stack resizes', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const stack = b.view.container.querySelector<HTMLElement>('[data-hero-chrome]')!.parentElement!
    const card = stack.querySelector<HTMLElement>('[data-composer-card]')!
    const rect = vi.spyOn(card, 'getBoundingClientRect')
    rect.mockReturnValue(new DOMRect(0, 400, 600, 114))
    fireResize(stack, 600, 240)
    rect.mockReturnValue(new DOMRect(0, 364, 600, 186))
    fireResize(stack, 600, 312)
    rect.mockReturnValue(new DOMRect())
    fireResize(stack, 0, 0)

    rect.mockReturnValue(new DOMRect(0, 800, 600, 98))
    act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptAttempted: true })) })
    expect(stack.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('-436px')
    expect(resizeObservers.some(observer => observer.targets.includes(stack))).toBe(false)
  })

  it('glides on the local first message before running or the receipt and keeps the new draft', async () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const input = b.view.getByRole('textbox')
    const stack = b.view.container.querySelector<HTMLElement>('[data-hero-chrome]')!.parentElement!
    const card = stack.querySelector<HTMLElement>('[data-composer-card]')!
    const rect = vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 360, 600, 186))
    fireResize(stack, 600, 312)

    const receipt = Promise.withResolvers<{ kind: 'success' }>()
    b.sink.mockReturnValueOnce(receipt.promise)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(b.sink).toHaveBeenCalledOnce()
    expect(b.wiring.snapshot.draft).toBe('')
    rect.mockReturnValue(new DOMRect(0, 800, 600, 98))
    act(() => { b.session.set(sessionSnapshotOf({ blank: false, promptAttempted: true, awaitingFirstTurn: true })) })
    expect(b.frameOwner()).toEqual({ hero: false })
    expect(b.view.container.querySelector('[data-dshd-caption="title"]')).not.toBeNull()
    expect(stack.hasAttribute('data-composer-entering')).toBe(true)
    expect(stack.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('-440px')

    act(() => { b.wiring.setDraft('next message') })
    act(() => { b.session.set(sessionSnapshotOf({ blank: false, running: true, promptAttempted: true })) })
    expect(b.frameOwner()).toEqual({ hero: false })
    await act(async () => {
      receipt.resolve({ kind: 'success' })
      await receipt.promise
    })
    expect(b.frameOwner()).toEqual({ hero: false })
    expect(b.wiring.snapshot.draft).toBe('next message')
    expect(b.view.container.querySelector('[data-dshd-caption="title"]')).not.toBeNull()
    expect(b.view.getByRole('textbox')).toBe(input)
    expect(stack.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('-440px')
  })

  it('starts the glide in the send commit without waiting for the main thread', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const card = b.view.container.querySelector<HTMLElement>('[data-composer-card]')!
    const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    let base = 400
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => ({
      top: base, bottom: base + 100, left: 0, right: 600, width: 600, height: 100, x: 0, y: base, toJSON: () => ({}),
    }))
    fireResize(scroller)
    vi.useFakeTimers()
    try {
      base = 800
      act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptAttempted: true })) })
      const entering = b.view.container.querySelector<HTMLElement>('[data-composer-entering]')!
      // Set before paint with no paused hold: the compositor runs the glide
      // even while the commit's own work keeps the main thread busy.
      expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('-400px')
      expect(entering.style.getPropertyValue('animation-play-state')).toBe('')
      expect(vi.getTimerCount()).toBe(0)
      // Later layout changes do not rewrite the running glide.
      base = 900
      act(() => { fireResize(entering) })
      fireEvent.scroll(scroller)
      expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('-400px')
      fireEvent.animationEnd(entering)
      expect(entering.dataset.composerEntering).toBeUndefined()
      expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('runs the same zero-length glide under reduced motion and clears it', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
    const b = mount(sessionSnapshotOf({ blank: true }))
    act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptAttempted: true })) })
    const entering = b.view.container.querySelector<HTMLElement>('[data-composer-entering]')!
    // The reduced-motion theme zeroes the duration token, so the card lands
    // at once; the end event still clears the marker.
    expect(entering.style.getPropertyValue('animation-play-state')).toBe('')
    fireEvent.animationEnd(entering)
    expect(entering.dataset.composerEntering).toBeUndefined()
  })
  it('does not animate when loaded history replaces an empty shell', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    act(() => { b.session.set(sessionSnapshotOf({ blank: false })) })
    expect(b.view.container.querySelector('[data-composer-entering]')).toBeNull()
  })

  it('clears canceled motion so an overlay cannot replay it when dismissed', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptAttempted: true })) })
    const entering = b.view.container.querySelector<HTMLElement>('[data-composer-entering]')!
    fireEvent(entering, new Event('animationcancel', { bubbles: true }))
    expect(entering.hasAttribute('data-composer-entering')).toBe(false)
    expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('')
  })

  it('cancels first-send motion when the composer returns to a blank session', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    act(() => { b.session.set(sessionSnapshotOf({ blank: true, promptAttempted: true })) })
    const entering = b.view.container.querySelector<HTMLElement>('[data-composer-entering]')!
    act(() => { b.session.set(sessionSnapshotOf({ blank: true })) })
    expect(entering.hasAttribute('data-composer-entering')).toBe(false)
    expect(entering.style.getPropertyValue('--dsh-composer-enter-offset')).toBe('')
  })

  it('keeps the Chat fallback selected by id when a view is inserted before it', () => {
    const viewTabs: ViewTab[] = [
      { id: 'chat', label: "Session" },
      { id: 'trajectory', label: 'Trajectory' },
    ]
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs })
    // A removed dynamic view leaves its persisted id behind. The visible
    // fallback is Chat and must stay Chat when another lower-order view lands.
    act(() => { b.store.actions.setView('removed-view') })
    expect(b.view.getByTestId('view-chat')).toBeTruthy()

    viewTabs.unshift({ id: 'new-view', label: 'New view' })
    b.rerender()

    expect(b.view.getByTestId('view-chat')).toBeTruthy()
    expect(b.view.queryByTestId('view-new-view')).toBeNull()
    expect(b.view.getByRole('tab', { name: "Session" }).getAttribute('aria-selected')).toBe('true')
    expect(b.view.getByRole('tab', { name: 'New view' }).getAttribute('aria-selected')).toBe('false')
    // The browser drag lane anchors its header tab-strip probe on this marker.
    expect(b.view.getByRole('tablist').hasAttribute('data-conversation-tabs')).toBe(true)
  })

  it('keeps title and session actions in one caption row with view switching below it', () => {
    const b = mount(sessionSnapshotOf())
    const row = b.view.container.querySelector('[data-dshd-caption="title"]')
    const header = row?.parentElement
    const tabs = b.view.getByRole('tablist')
    const tabRow = tabs.parentElement
    expect(row?.contains(b.view.getByText('Child'))).toBe(true)
    expect(row?.contains(b.view.getByTestId('view-conversation.session.header.actions'))).toBe(true)
    expect(header?.tagName).toBe('HEADER')
    expect(tabRow?.parentElement).toBe(header)
    expect(row?.contains(tabs)).toBe(false)
    expect(row?.nextElementSibling).toBe(tabRow)
    expect(tabs.hasAttribute('data-conversation-tabs')).toBe(true)

    fireEvent.click(b.view.getByRole('tab', { name: 'Trajectory' }))
    expect(b.view.getByRole('tab', { name: 'Trajectory' }).getAttribute('aria-selected')).toBe('true')
    expect(b.store.getSnapshot().view).toBe('trajectory')
    expect(b.view.getByTestId('view-trajectory')).toBeTruthy()
    fireEvent.click(b.view.getByRole('tab', { name: "Session" }))
    expect(b.view.getByRole('tab', { name: "Session" }).getAttribute('aria-selected')).toBe('true')
    expect(b.store.getSnapshot().view).toBe('chat')
    expect(b.view.getByTestId('view-chat')).toBeTruthy()
  })

  it.each([false, true])('omits only the caption context-menu trigger in Wisle (desktop=%s)', desktop => {
    if (desktop) vi.stubGlobal('shell', { windowAction: vi.fn() })
    const b = mount(sessionSnapshotOf(), undefined, undefined, { entryActions: true })
    if (desktop) expect(b.headerFactory).not.toHaveBeenCalled()
    else expect(b.headerFactory).toHaveBeenCalledWith('contextMenu.button', expect.objectContaining({
      target: expect.objectContaining({ kind: 'sessionHeader' }),
    }))
    expect(b.view.getByTestId('view-conversation.session.header.utilities')).toBeTruthy()
    expect(b.view.getByRole('button', { name: zh['session.moreViews'] })).toBeTruthy()
  })

  it('hides the Chat/Trajectory tablist when view tabs are disabled', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabsChrome: false })
    expect(b.view.queryByRole('tablist')).toBeNull()
  })

  it('keeps Chat outside at the narrowest width even when it registers after other Views', () => {
    const viewTabs = ['trajectory', 'timeline', 'chat', 'notes'].map(id => ({ id, label: id }))
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, entryActions: true })
    act(() => { fireResize(b.view.getByRole('tablist').parentElement!, 180) })
    expect(within(b.view.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['chat'])
    fireEvent.click(b.view.getByRole('button', { name: zh['session.moreViews'] }))
    expect(b.actionsOwner().entries.map(entry => entry.id)).toEqual(['trajectory', 'timeline', 'notes'])
    act(() => { b.actionsOwner().onOpen('trajectory') })
    expect(b.view.getByRole('tab', { name: 'chat' })).toBeTruthy()
    expect(b.view.queryByRole('tab', { name: 'trajectory' })).toBeNull()
    expect(b.actionsOwner().entries.find(entry => entry.id === 'trajectory')?.active).toBe(true)
  })

  it('keeps every preferred View outside when ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const viewTabs = ['chat', 'trajectory', 'timeline'].map(id => ({ id, label: id }))
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, entryActions: true, headerOnly: true })
    expect(within(b.view.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['chat', 'trajectory', 'timeline'])
    fireEvent.click(b.view.getByRole('button', { name: zh['session.moreViews'] }))
    expect(b.actionsOwner().entries).toEqual([])
  })

  it('keeps an unpinned View selected without exposing its tab', () => {
    const viewTabs: ViewTab[] = [
      { id: 'chat', label: "Session" },
      { id: 'trajectory', label: 'Trajectory' },
      { id: 'timeline', label: 'Timeline' },
    ]
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, unpinnedViews: ['chat', 'trajectory', 'removed-view'] })
    act(() => { b.store.actions.setView('trajectory') })
    const tabs = (): HTMLElement[] => within(b.view.getByRole('tablist')).getAllByRole('tab')
    expect(tabs().map(tab => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ["Session", 'false'], ['Timeline', 'false'],
    ])
    expect(b.view.getByTestId('view-trajectory')).toBeTruthy()
    act(() => { b.store.actions.setView('chat') })
    expect(tabs().map(tab => tab.textContent)).toEqual(["Session", 'Timeline'])
  })

  it('keeps the tab row and More after the tabs while every other View is unpinned', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { unpinnedViews: ['trajectory'], entryActions: true })
    const tablist = b.view.getByRole('tablist')
    expect(within(tablist).getAllByRole('tab').map(tab => tab.textContent)).toEqual(["Session"])
    const more = b.view.getByRole('button', { name: zh['session.moreViews'] })
    expect(tablist.nextElementSibling?.contains(more)).toBe(true)
    expect(more.getAttribute('aria-haspopup')).toBe('menu')
    expect(b.view.queryByRole('menu')).toBeNull()
  })

  it('offers a View tab tooltip only when the label is expected to overflow', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      viewTabs: [
        { id: 'chat', label: "Session" },
        { id: 'short', label: '轨迹' },
        { id: 'long-cjk', label: '很长的视图名称' },
        { id: 'long-latin', label: 'A very long view name' },
      ],
      headerOnly: true,
    })
    const tooltipFor = (label: string): string | null => {
      const span = within(b.view.getByRole('tab', { name: label })).getByText(label)
      fireEvent.pointerEnter(span)
      // A withdrawn bubble fades out aria-hidden while the next one opens.
      const tooltip = screen.queryAllByRole('tooltip', { hidden: true })
        .find(node => node.getAttribute('aria-hidden') !== 'true')?.textContent ?? null
      fireEvent.pointerLeave(span)
      return tooltip
    }
    expect(tooltipFor("Session")).toBeNull()
    expect(tooltipFor('轨迹')).toBeNull()
    expect(tooltipFor('很长的视图名称')).toBe('很长的视图名称')
    expect(tooltipFor('A very long view name')).toBe('A very long view name')
  })

  it('reuses the width budget on View roster and selection changes without a window resize listener', () => {
    let width = 1000
    const readWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    const viewTabs: ViewTab[] = [
      { id: 'chat', label: "Session" },
      { id: 'trajectory', label: 'Trajectory' },
      { id: 'timeline', label: 'Timeline' },
      { id: 'inspector', label: 'Inspector' },
    ]
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, entryActions: true })
    act(() => { fireResize(b.view.getByRole('tablist').parentElement!, width) })
    const external = () => within(b.view.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent)
    const row = b.view.getByRole('tablist').parentElement!
    // Every preferred View stays outside until the first delivery; the budget never reads layout.
    expect(external()).toEqual(["Session", 'Trajectory', 'Timeline', 'Inspector'])
    act(() => { fireResize(row, 480) })
    expect(external()).toEqual(["Session", 'Trajectory', 'Timeline'])
    fireEvent.click(b.view.getByRole('button', { name: zh['session.moreViews'] }))
    expect(b.actionsOwner().entries.map(entry => entry.id)).toEqual(['inspector'])
    act(() => { b.actionsOwner().onOpen('inspector') })
    expect(external()).toEqual(["Session", 'Trajectory', 'Timeline'])
    expect(b.actionsOwner().entries.find(entry => entry.id === 'inspector')?.active).toBe(true)
    expect(b.view.getByRole('button', { name: zh['session.moreViews'] })).toBeTruthy()
    const rowReads = () => readWidth.mock.contexts.filter(element => element === row).length
    expect(rowReads()).toBe(0)
    width = 1000
    fireEvent(window, new Event('resize'))
    act(() => { b.store.actions.setView('timeline') })
    expect(rowReads()).toBe(0)
    expect(external()).toEqual(["Session", 'Trajectory', 'Timeline'])
    viewTabs.splice(1, 1)
    act(() => { b.store.actions.setView('chat') })
    expect(external()).toEqual(["Session", 'Timeline', 'Inspector'])
    expect(rowReads()).toBe(0)
    expect(b.actionsOwner().entries).toEqual([])
    expect(b.setPinned).not.toHaveBeenCalled()
  })

  it('folds and restores Views on container resize without changing selection, and disconnects on unmount', () => {
    const liveWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
    const viewTabs = ['chat', 'trajectory', 'timeline', 'inspector', 'notes'].map(id => ({ id, label: id }))
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, entryActions: true })
    const row = b.view.getByRole('tablist').parentElement!
    const external = () => within(b.view.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent)
    expect(external()).toEqual(viewTabs.map(tab => tab.label))
    act(() => { b.store.actions.setView('notes') })
    // 287.6px rounds to 288px (two Views); do not re-read a changed DOM during delivery.
    act(() => { fireResize(row, 287.6) })
    expect(external()).toEqual(['chat', 'trajectory'])
    fireEvent.click(b.view.getByRole('button', { name: zh['session.moreViews'] }))
    expect(b.actionsOwner().entries.map(entry => entry.id)).toEqual(['timeline', 'inspector', 'notes'])
    expect(b.actionsOwner().entries.find(entry => entry.id === 'notes')?.active).toBe(true)
    act(() => { fireResize(row, 1000) })
    expect(liveWidth.mock.contexts).not.toContain(row)
    expect(external()).toEqual(viewTabs.map(tab => tab.label))
    expect(b.view.getByRole('tab', { name: 'notes' }).getAttribute('aria-selected')).toBe('true')
    expect(b.actionsOwner().entries).toEqual([])
    expect(b.setPinned).not.toHaveBeenCalled()
    const observers = resizeObservers.filter(observer => observer.targets.includes(row))
    expect(observers).toHaveLength(1)
    b.view.unmount()
    expect(observers[0]!.targets).toEqual([])
  })

  it('keeps all five Views outside when the sampled width budget is sufficient', () => {
    const viewTabs = ['chat', 'trajectory', 'timeline', 'inspector', 'notes'].map(id => ({ id, label: id }))
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, entryActions: true })
    act(() => { fireResize(b.view.getByRole('tablist').parentElement!, 1000) })
    expect(within(b.view.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent))
      .toEqual(viewTabs.map(tab => tab.label))
    fireEvent.click(b.view.getByRole('button', { name: zh['session.moreViews'] }))
    expect(b.actionsOwner().entries).toEqual([])
  })

  it('omits More while the View actions list has no registrations', () => {
    const b = mount(sessionSnapshotOf())
    expect(b.view.getByRole('tablist')).toBeTruthy()
    expect(b.view.queryByRole('button', { name: zh['session.moreViews'] })).toBeNull()
  })

  it('omits the tab row and More while Chat is the only registered View', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs: [{ id: 'chat', label: "Session" }], entryActions: true })
    expect(b.view.queryByRole('tablist')).toBeNull()
    expect(b.view.queryByRole('button', { name: zh['session.moreViews'] })).toBeNull()
  })

  it('hands the More menu the non-Chat Views with their pin state and this Session\'s selection', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { unpinnedViews: ['trajectory'], entryActions: true })
    const more = b.view.getByRole('button', { name: zh['session.moreViews'] })
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(within(b.view.getByRole('menu')).getByRole('menuitem', { name: 'Header view action' })).toBeTruthy()
    expect(b.actionsOwner().entries).toEqual([{ id: 'trajectory', label: 'Trajectory', pinned: false, active: false }])
    b.actionsOwner().onPinnedChange('trajectory', true)
    expect(b.setPinned).toHaveBeenCalledExactlyOnceWith('trajectory', true)
    act(() => { b.actionsOwner().onOpen('trajectory') })
    expect(b.view.getByTestId('view-trajectory')).toBeTruthy()
    expect(b.view.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
    expect(b.actionsOwner().entries).toEqual([{ id: 'trajectory', label: 'Trajectory', pinned: false, active: true }])
    fireEvent.click(b.view.getByRole('menuitem', { name: 'Header view action' }))
    expect(b.view.queryByRole('menu')).toBeNull()
    expect(more.getAttribute('aria-expanded')).toBe('false')
  })

  it('rolls the pending workspace label back when switching fails', async () => {
    const selectWorkspace = vi.fn<WorkspaceSelectedHandler>(async () => { throw new Error('connect failed') })
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
      selectWorkspace,
    )
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { onPick(id: WorkspaceId): void }
    await act(async () => { owner.onPick(wid('second')); await Promise.resolve() })
    expect(selectWorkspace).toHaveBeenCalledWith(wid('second'), b.moveDraft)
    expect(b.view.queryByText('Selected Folder')).toBeNull()
    expect(b.view.getByText('one')).toBeTruthy()
  })

  it('offers General from the chip menu, shows that copy while pending, and rolls back on failure', async () => {
    const selectNoDirectory = vi.fn(async () => {})
    const b = mount(sessionSnapshotOf({ blank: true }), undefined, undefined, { selectNoDirectory })
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as {
      open: boolean
      noDirectorySelected?: boolean
      onPickNoDirectory(): void
    }
    expect(owner.open).toBe(true)
    expect(owner.noDirectorySelected).toBe(false)
    await act(async () => { owner.onPickNoDirectory(); await Promise.resolve() })
    expect(selectNoDirectory).toHaveBeenCalledTimes(1)
    // The chip speaks for the pending target and the picker marks that entry.
    expect(b.view.getByText('通用对话')).toBeTruthy()
    expect((b.pickerOwner() as { noDirectorySelected?: boolean }).noDirectorySelected).toBe(true)
    // Picking a Workspace afterwards drops the no-directory pending state.
    act(() => { (b.pickerOwner() as { onPick(id: WorkspaceId): void }).onPick(wid('one')) })
    expect((b.pickerOwner() as { noDirectorySelected?: boolean }).noDirectorySelected).toBe(false)
    b.view.unmount()

    const failing = mount(sessionSnapshotOf({ blank: true }), undefined, undefined, {
      selectNoDirectory: vi.fn(async () => { throw new Error('connect failed') }),
    })
    fireEvent.click(failing.view.getByRole('button', { name: '选择工作区' }))
    const failingOwner = failing.pickerOwner() as { onPickNoDirectory(): void }
    await act(async () => { failingOwner.onPickNoDirectory(); await Promise.resolve() })
    expect(failing.view.queryByText('通用对话')).toBeNull()
    expect(failing.view.getByText('one')).toBeTruthy()
  })

  it('a blank session in the Host scratch cwd is a no-directory task: chip copy, composer unlocked', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      [workspace('one')],
      undefined,
      { summaryBlank: true, summaryCwd: SCRATCH },
    )
    // Never the scratch directory's basename — membership plus cwd decide.
    expect(b.view.getByText('通用对话')).toBeTruthy()
    expect(b.view.queryByText('no-workspace')).toBeNull()
    // The composer is a live text surface, not the Workspace trigger.
    const box = b.view.getByRole('textbox')
    expect(box.getAttribute('aria-haspopup')).toBeNull()
    expect(box.getAttribute('data-placeholder')).not.toBe('选择一个工作区开始')
    expect((b.pickerOwner() as { noDirectorySelected?: boolean }).noDirectorySelected).toBe(true)
  })

  it('a blank session whose Workspace was deleted stays inert instead of posing as a task', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      [workspace('other')],
      undefined,
      { summaryBlank: true, summaryCwd: '/projects/deleted' },
    )
    expect(b.view.queryByText('通用对话')).toBeNull()
    expect(b.view.queryByText('deleted')).toBeNull()
    expect(b.view.getByRole('button', { name: '选择工作区' })).toBeTruthy()
    // The composer stays the Workspace trigger (inert) until a target is picked.
    const box = b.view.getByRole('textbox')
    expect(box.getAttribute('aria-haspopup')).toBe('menu')
    expect(box.getAttribute('data-placeholder')).toBe('选择一个工作区开始')
    expect((b.pickerOwner() as { noDirectorySelected?: boolean }).noDirectorySelected).toBe(false)
  })

  it('blank session keeps the interactive picker chip (workspace switchable until the first message)', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const chip = b.view.getByRole('button', { name: '选择工作区' })
    expect((chip as HTMLButtonElement).disabled).toBe(false)
    expect(b.slotCalls).toContain('conversation.hero.workspace')
    // The agent-preset chip sits in the same row, for the same reason: both
    // choices are only open before the first message.
    expect(b.slotCalls).toContain('conversation.hero.agentPreset')
    expect(b.slotCalls).toContain('conversation.hero.options')
  })

  it('seats the New Session options between the workspace selector and agent-preset chip, including on cold start', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const chip = within(b.view.container).getByRole('button', { name: '选择工作区' })
    const preset = within(b.view.container).getByTestId('view-conversation.hero.agentPreset')
    const options = within(b.view.container).getByTestId('view-conversation.hero.options')
    expect(options.parentElement?.previousElementSibling).toBe(chip)
    expect(options.parentElement?.nextElementSibling).toBe(preset)

    const optionsCall = b.heroOptionsOwner() as { onOpenWorkspacePicker?: () => void } | undefined
    expect(typeof optionsCall?.onOpenWorkspacePicker).toBe('function')
    expect((b.pickerOwner() as { open?: boolean }).open).toBe(false)
    act(() => { optionsCall?.onOpenWorkspacePicker?.() })
    expect((b.pickerOwner() as { open?: boolean }).open).toBe(true)

    const cold = mount(sessionSnapshotOf(), [], undefined, { sessionId: undefined })
    expect(cold.slotCalls).toContain('conversation.hero.agentPreset')
    expect(cold.slotCalls).toContain('conversation.hero.options')
    const coldCall = cold.heroOptionsOwner() as { onOpenWorkspacePicker?: () => void } | undefined
    expect(typeof coldCall?.onOpenWorkspacePicker).toBe('function')

    const cloudId = sid('cloud:sp-1:ses-1')
    const cloudSession = mount(
      sessionSnapshotOf({ sessionId: cloudId, blank: true }),
      [],
      undefined,
      { sessionId: cloudId, summaryBlank: true, summaryCwd: '/workspace', summaryBackend: 'cloud' },
    )
    const cloudBox = within(cloudSession.view.container).getByRole('textbox')
    expect(cloudBox.getAttribute('aria-disabled')).not.toBe('true')
    expect(cloudBox.getAttribute('aria-haspopup')).toBeNull()
  })

  it('hands the New Session options the draft-carrying open', () => {
    const openWithDraft = vi.fn()
    const b = mount(sessionSnapshotOf({ blank: true }), undefined, undefined, { openWithDraft })
    const owner = b.heroOptionsOwner() as { openWithDraft(sessionId: SessionId): void }
    owner.openWithDraft(sid('lead'))
    expect(openWithDraft).toHaveBeenCalledWith(sid('lead'))
  })

  it('prompt failure renders the promptError strip (ordinary failure, no transaction UI)', () => {
    const b = mount(sessionSnapshotOf({
      promptError: { op: 'send', error: { code: 'offline', message: 'Message send failed' } as never },
    }))
    expect(b.view.getByRole('alert').textContent).toContain('Message send failed (offline)')
    expect(b.view.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('marks the body with its occurrence variant for stylesheets scoped to the main Conversation', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    expect(content.getAttribute('data-conversation-variant')).toBe('main')
  })

  it('publishes the column width as a px variable on the body for the shared width axis', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    const readWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    act(() => { fireResize(content, 1199.75) })
    expect(content.style.getPropertyValue('--dsh-conversation-column-width')).toBe('1200px')
    expect(readWidth.mock.contexts).not.toContain(content)
    // No dragged preference: the user-width override stays absent so the
    // adaptive clamp term applies.
    expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('')
  })

  it('drag → persist → window clamp round-trip on a width handle', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    Object.defineProperty(content, 'offsetWidth', { value: 1600, configurable: true })
    act(() => { fireResize(content, 1600) })
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    expect(handle).not.toBeNull()
    // jsdom lacks pointer capture: emulate per-element so hasPointerCapture
    // gates pass; the finally block restores the original descriptors so the
    // stubs cannot leak into later tests.
    const names = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const
    const originals = names.map(name =>
      [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const)
    const captured = new Set<Element>()
    Element.prototype.setPointerCapture = function () { captured.add(this) }
    Element.prototype.releasePointerCapture = function () { captured.delete(this) }
    Element.prototype.hasPointerCapture = function () { return captured.has(this) }
    try {
      // Base resolves from the adaptive clamp: min(1600*0.64, 880) = 880.
      // Dragging the right handle outward by 25px widens by 2×25 = 50 → 930,
      // inside both bounds (max = 1600 − 176 = 1424 keeps the handles on-column).
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 825, clientY: 300 })
      expect(handle.style.getPropertyValue('--dsh-width-handle-pointer-y')).toBe('300px')
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 825, clientY: 300 })
      expect(handle.hasAttribute('data-dragging')).toBe(false)
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('930px')
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
      // Window shrinks: the displayed width re-clamps (900 − 176 = 724) but the
      // preference stays.
      Object.defineProperty(content, 'offsetWidth', { value: 900, configurable: true })
      act(() => { fireResize(content, 900) })
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('724px')
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
      // A press without travel (a real double-click delivers two such
      // press/release rounds) must not commit the clamped display value over
      // the stored preference.
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('724px')
      // No reset affordance on the handle: double-click leaves the preference alone.
      fireEvent.doubleClick(handle)
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
    } finally {
      for (const [name, descriptor] of originals) {
        if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, name)
        else Object.defineProperty(Element.prototype, name, descriptor)
      }
    }
  })

  it('changes the width by the pointer travel, not twice it, while the scrollport pads its end for a reserve', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    const scrollport = content.querySelector('[data-conversation-scroll]') as HTMLElement
    Object.defineProperty(content, 'offsetWidth', { value: 1600, configurable: true })
    act(() => { fireResize(content, 1600) })
    const handle = b.view.container.querySelector('[data-width-handle="left"]') as HTMLElement
    const names = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const
    const originals = names.map(name =>
      [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const)
    const captured = new Set<Element>()
    Element.prototype.setPointerCapture = function () { captured.add(this) }
    Element.prototype.releasePointerCapture = function () { captured.delete(this) }
    Element.prototype.hasPointerCapture = function () { return captured.has(this) }
    // The end inset as the layout resolves it; jsdom computes none.
    let inset = '176px'
    const computed = globalThis.getComputedStyle
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element, pseudo) => element === scrollport
      ? { paddingInlineEnd: inset } as CSSStyleDeclaration
      : computed(element, pseudo))
    try {
      // The reserve holds the column's end edge: 25px outward on the start handle moves the start edge 25px → 880 + 25.
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 375, clientY: 300 })
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('905px')
      // Without the inset the column is centered and both edges move: 905 + 2 × 10.
      inset = '0px'
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 390, clientY: 300 })
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('925px')
    } finally {
      for (const [name, descriptor] of originals) {
        if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, name)
        else Object.defineProperty(Element.prototype, name, descriptor)
      }
    }
  })

  it.each(['desktop', 'phone'])('shares only changed viewport and composer dimensions on %s', layout => {
    vi.useFakeTimers()
    try {
      const b = mount(sessionSnapshotOf())
      if (layout === 'phone') b.view.container.setAttribute('data-phone', '')
      const body = b.view.container.querySelector<HTMLElement>('[data-conversation-content]')!
      const scrollport = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
      Object.defineProperty(scrollport, 'clientHeight', { value: 480, configurable: true })
      Object.defineProperty(scrollport, 'clientWidth', { value: 1153, configurable: true })
      fireResize(scrollport, 1168, 480)
      fireResize(seat, 740, 152)
      act(() => { vi.advanceTimersByTime(20) })
      expect(scrollport.style.getPropertyValue('--dsh-composer-reserve')).toBe('152px')
      expect(scrollport.style.getPropertyValue('--dsh-composer-height')).toBe('152px')
      expect(scrollport.style.getPropertyValue('--dsh-conversation-viewport-height')).toBe('480px')
      expect(body.style.getPropertyValue('--dsh-conversation-viewport-width')).toBe('1153px')
      expect(scrollport.style.getPropertyValue('--dsh-conversation-viewport-width')).toBe('')

      const write = vi.spyOn(body.style, 'setProperty')
      const writeHeight = vi.spyOn(scrollport.style, 'setProperty')
      fireResize(scrollport, 1168, 480)
      fireResize(seat, 740, 152)
      act(() => { vi.advanceTimersByTime(20) })
      expect(write).not.toHaveBeenCalled()
      expect(writeHeight).not.toHaveBeenCalled()
      // A hidden container (0px blockSize) must not clobber positive composer metrics.
      fireResize(seat, 0, 0)
      act(() => { vi.advanceTimersByTime(20) })
      expect(scrollport.style.getPropertyValue('--dsh-composer-reserve')).toBe('152px')
      expect(scrollport.style.getPropertyValue('--dsh-composer-height')).toBe('152px')
      expect(scrollport.style.getPropertyValue('--dsh-composer-live-height')).toBe('152px')
      Object.defineProperty(scrollport, 'clientWidth', { value: 993, configurable: true })
      fireResize(scrollport, 1008, 480)
      expect(write.mock.calls).toEqual([['--dsh-conversation-viewport-width', '993px']])
      expect(writeHeight).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps persisted user width and seat reserve across session switches on the resident surface', () => {
    vi.useFakeTimers()
    localStorage.setItem('dsh.conversation.contentWidth', '930')
    try {
      const surface = mount(sessionSnapshotOf())
      const body = surface.view.container.querySelector<HTMLElement>('[data-conversation-content]')!
      const scroll = surface.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const seat = surface.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
      Object.defineProperty(scroll, 'clientHeight', { value: 600, configurable: true })
      Object.defineProperty(scroll, 'clientWidth', { value: 1580, configurable: true })
      act(() => {
        fireResize(body, 1600, 600)
        fireResize(scroll, 1600, 600)
        fireResize(seat, 740, 148)
        vi.advanceTimersByTime(20)
      })

      // Switching sessions on the resident surface preserves all geometry variables with 0 unmount.
      act(() => { surface.rerender({ sessionId: sid('s2') }) })
      expect(surface.view.container.querySelector('[data-conversation-content]')).toBe(body)
      expect(body.style.getPropertyValue('--dsh-conversation-column-width')).toBe('1600px')
      expect(body.style.getPropertyValue('--dsh-chat-user-width')).toBe('930px')
      expect(scroll.style.getPropertyValue('--dsh-composer-reserve')).toBe('148px')
      expect(scroll.style.getPropertyValue('--dsh-composer-height')).toBe('148px')
      // Hidden container reporting 0px must not clobber column width or user width.
      act(() => { fireResize(body, 0, 0) })
      expect(body.style.getPropertyValue('--dsh-conversation-column-width')).toBe('1600px')
      expect(body.style.getPropertyValue('--dsh-chat-user-width')).toBe('930px')
      surface.view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let a full-viewport hero seat pollute the docked reserve of the next active session', () => {
    vi.useFakeTimers()
    try {
      const surface = mount(sessionSnapshotOf({ blank: true }))
      const body = surface.view.container.querySelector<HTMLElement>('[data-conversation-content]')!
      const scroll = surface.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const seat = surface.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
      Object.defineProperty(scroll, 'clientHeight', { value: 824, configurable: true })
      Object.defineProperty(scroll, 'clientWidth', { value: 1132, configurable: true })
      act(() => {
        fireResize(body, 1132, 824)
        fireResize(scroll, 1132, 824)
        fireResize(seat, 1132, 824)
        vi.advanceTimersByTime(20)
      })

      // Transition to an active session on the same resident surface.
      act(() => {
        surface.session.set(sessionSnapshotOf({ blank: false }))
      })
      expect(scroll.style.getPropertyValue('--dsh-composer-reserve')).toBe('')
      expect(scroll.style.getPropertyValue('--dsh-composer-height')).toBe('')
      expect(scroll.style.getPropertyValue('--dsh-composer-live-height')).toBe('')
      expect(scroll.style.getPropertyValue('--dsh-conversation-viewport-height')).toBe('824px')
      surface.view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the seat ResizeObserver stable across useInput replacement during blank-session adoption', () => {
    vi.useFakeTimers()
    try {
      const b = mount(sessionSnapshotOf({ blank: true }), undefined, undefined, { sessionId: undefined, summaryBlank: true })
      const scrollport = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
      fireResize(seat, 740, 144)
      act(() => { vi.advanceTimersByTime(20) })
      const beforeObservers = resizeObservers.filter(observer => observer.targets.includes(seat))
      expect(beforeObservers).toHaveLength(1)
      expect(scrollport.style.getPropertyValue('--dsh-composer-height')).toBe('144px')

      // Adopting the first session swaps useInput to a new bound selector hook.
      const nextUseInput = bindSnapshotSelector(b.wiring.state)
      act(() => { b.rerender({ sessionId: SID, useInput: nextUseInput }) })
      const afterObservers = resizeObservers.filter(observer => observer.targets.includes(seat))
      expect(afterObservers).toEqual(beforeObservers)
      expect(scrollport.style.getPropertyValue('--dsh-composer-height')).toBe('144px')
      expect(scrollport.style.getPropertyValue('--dsh-composer-live-height')).toBe('144px')
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds initial view tabs on narrow viewports without reading clientWidth or collapsing on 0px delivery', () => {
    const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true })
    try {
      const readWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      const viewTabs = ['chat', 'trajectory', 'timeline', 'inspector', 'notes'].map(id => ({ id, label: id }))
      const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs, entryActions: true })
      const row = b.view.getByRole('tablist').parentElement!
      const external = () => within(b.view.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent)
      expect(external()).toEqual(['chat', 'trajectory'])
      expect(readWidth.mock.contexts).not.toContain(row)
      act(() => { fireResize(row, 480) })
      expect(external()).toEqual(['chat', 'trajectory', 'timeline'])
      // Hidden container reporting 0px keeps the previous tab budget.
      act(() => { fireResize(row, 0) })
      expect(external()).toEqual(['chat', 'trajectory', 'timeline'])
    } finally {
      if (originalInnerWidth !== undefined) Object.defineProperty(window, 'innerWidth', originalInnerWidth)
    }
  })

  it('forwards wheel scrolling from a width handle to the transcript', () => {
    const b = mount(sessionSnapshotOf())
    const scrollport = b.view.container.querySelector('[data-conversation-scroll]') as HTMLElement
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const scrollBy = vi.fn()
    Object.defineProperty(scrollport, 'clientHeight', { value: 480, configurable: true })
    Object.defineProperty(scrollport, 'scrollBy', { value: scrollBy, configurable: true })
    scrollport.style.lineHeight = '20px'

    fireEvent.wheel(handle, { deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 120 })

    fireEvent.wheel(handle, { deltaY: 3, deltaMode: 1 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 60 })
    scrollport.style.lineHeight = 'normal'
    fireEvent.wheel(handle, { deltaY: 3, deltaMode: 1 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 48 })
    fireEvent.wheel(handle, { deltaY: -1, deltaMode: 2 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -480 })
    const calls = scrollBy.mock.calls.length
    fireEvent.wheel(handle, { deltaY: 0, deltaMode: 0 })
    fireEvent.wheel(handle, { ctrlKey: true, deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenCalledTimes(calls)
  })

  it('does not check capture, measure, style, or schedule width-handle moves before dragging', () => {
    const b = mount(sessionSnapshotOf())
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const capture = vi.fn(() => false)
    Object.defineProperty(handle, 'hasPointerCapture', { value: capture })
    const measure = vi.spyOn(handle, 'getBoundingClientRect')
    const style = vi.spyOn(handle.style, 'setProperty')
    const schedule = vi.spyOn(globalThis, 'requestAnimationFrame')
    try {
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 802, clientY: 302 })
      expect(capture).not.toHaveBeenCalled()
      expect(measure).not.toHaveBeenCalled()
      expect(style).not.toHaveBeenCalled()
      expect(schedule).not.toHaveBeenCalled()
    } finally {
      schedule.mockRestore()
      style.mockRestore()
      measure.mockRestore()
    }
  })

  it('starts width dragging only from the primary pointer button', () => {
    const b = mount(sessionSnapshotOf())
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const captured = new Set<number>()
    Object.defineProperties(handle, {
      setPointerCapture: { configurable: true, value: (pointerId: number) => { captured.add(pointerId) } },
      releasePointerCapture: { configurable: true, value: (pointerId: number) => { captured.delete(pointerId) } },
      hasPointerCapture: { configurable: true, value: (pointerId: number) => captured.has(pointerId) },
    })
    fireEvent.pointerDown(handle, { pointerId: 1, button: 1, clientX: 800, clientY: 300 })
    expect(handle.hasAttribute('data-dragging')).toBe(false)
    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 800, clientY: 300 })
    expect(handle.hasAttribute('data-dragging')).toBe(true)
    fireEvent.pointerCancel(handle, { pointerId: 2 })
    expect(handle.hasAttribute('data-dragging')).toBe(false)
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 825, clientY: 300 })
    expect(handle.style.getPropertyValue('--dsh-width-handle-pointer-y')).toBe('')
  })

  it('hero phase renders no width handles (no transcript to size)', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    expect(b.view.container.querySelector('[data-width-handle]')).toBeNull()
  })

  it.each(['full', 'cozy', 'compact'])('keeps one inline action instance at %s density', async density => {
    document.documentElement.dataset.titlebarDensity = density
    const b = mount(sessionSnapshotOf())
    expect(b.view.getAllByTestId('view-conversation.session.header.actions')).toHaveLength(1)
    expect(b.view.queryByRole('button', { name: '更多会话操作' })).toBeNull()
    act(() => { document.documentElement.dataset.titlebarDensity = 'full' })
    await act(async () => {})
    expect(b.view.getAllByTestId('view-conversation.session.header.actions')).toHaveLength(1)
    delete document.documentElement.dataset.titlebarDensity
  })

  it('collapses composer on scroll up while freezing expanded reserve, allows direct typing, and restores on bottom', async () => {
    vi.useFakeTimers()
    try {
      const b = mount(sessionSnapshotOf())
      act(() => { b.wiring.setDraft('') })
      const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
      const card = b.view.container.querySelector<HTMLElement>('[data-composer-card]')!
      const textbox = b.view.getByRole('textbox')

      let scrollTop = 1200
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 800 })
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value },
      })

      act(() => {
        fireResize(seat, 740, 140)
        vi.advanceTimersByTime(50)
      })
      expect(scroller.style.getPropertyValue('--dsh-composer-reserve')).toBe('140px')
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)

      // Initial scroll sync at bottom establishes baseline prevScrollTop = 1200.
      act(() => {
        fireEvent.scroll(scroller)
        vi.advanceTimersByTime(20)
      })
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)

      // Scroll up > 64px collapses seat and card, while keeping reserve frozen at 140px.
      scrollTop = 900
      act(() => {
        fireEvent.scroll(scroller)
        vi.advanceTimersByTime(20)
      })
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)
      expect(card.hasAttribute('data-composer-collapsed')).toBe(true)

      act(() => {
        fireResize(seat, 740, 38)
        vi.advanceTimersByTime(50)
      })
      expect(scroller.style.getPropertyValue('--dsh-composer-reserve')).toBe('140px')

      expect(scroller.style.getPropertyValue('--dsh-composer-height')).toBe('38px')
      expect(scroller.style.getPropertyValue('--dsh-composer-live-height')).toBe('38px')

      // Clicking and typing a single-line draft in the collapsed bar focuses editor without expanding.
      textbox.blur()
      act(() => { fireEvent.mouseDown(card, { button: 0 }) })
      expect(document.activeElement).toBe(textbox)
      act(() => { b.wiring.setDraft('single line draft') })
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)
      expect(card.hasAttribute('data-composer-collapsed')).toBe(true)

      // Scrolling back near bottom restores expanded state.
      scrollTop = 1190
      act(() => {
        fireEvent.scroll(scroller)
        vi.advanceTimersByTime(20)
      })
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('expands collapsed bar on multiline draft, popover, or composer overlay, but keeps single-line draft collapsed', async () => {
    const b = mount(sessionSnapshotOf())
    const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!

    let scrollTop = 1200
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 800 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    // Non-empty single-line draft ('ordinary draft') stays collapsed on scroll up.
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    // Inserting a newline expands immediately.
    act(() => { b.wiring.setDraft('first line\nsecond line') })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)

    // Back to single line, scroll to bottom then up -> collapses; opening a trigger menu expands immediately.
    act(() => { b.wiring.setDraft('single line') })
    scrollTop = 1200
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const menu = document.createElement('div')
    menu.setAttribute('data-trigger-menu', '')
    seat.appendChild(menu)
    await act(async () => { await Promise.resolve() })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
    menu.remove()

    // Collapse again, then mount a composer overlay -> expands.
    scrollTop = 1200
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const overlay = document.createElement('div')
    overlay.setAttribute('data-conversation-composer-overlay', '')
    scroller.appendChild(overlay)
    await act(async () => { await Promise.resolve() })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
    overlay.remove()
    await act(async () => { await Promise.resolve() })

    // Collapse again, then mount a popupSelect popover inside [data-composer-overlay] -> expands.
    scrollTop = 1200
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const overlayAnchor = document.createElement('div')
    overlayAnchor.setAttribute('data-composer-overlay', '')
    const popover = document.createElement('div')
    popover.setAttribute('data-dsh-motion', 'popover')
    overlayAnchor.appendChild(popover)
    seat.appendChild(overlayAnchor)
    await act(async () => { await Promise.resolve() })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
    overlayAnchor.remove()

    // Collapse again, then add an attachment -> expands.
    scrollTop = 1200
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    act(() => { b.wiring.addAttachments(['att-1' as never]) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
  })

  it('keeps single-line typing from re-rendering Views while updating the input dock and expanding on multiline draft', () => {
    const b = mount(sessionSnapshotOf())
    const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!

    let scrollTop = 1200
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 800 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const countSlot = (key: string) => b.slotCalls.filter(call => call === key).length
    const viewsBefore = countSlot('conversation.session')
    const frameBefore = countSlot('conversation.hero.frame')
    const dockBefore = countSlot('conversation.input.dock')

    act(() => { b.wiring.setDraft('typing a') })
    act(() => { b.wiring.setDraft('typing ab') })
    act(() => { b.wiring.setDraft('typing abc') })

    expect(countSlot('conversation.session')).toBe(viewsBefore)
    expect(countSlot('conversation.hero.frame')).toBe(frameBefore)
    expect(countSlot('conversation.input.dock')).toBeGreaterThan(dockBefore)
    expect((b.dockOwners.at(-1) as { input: { draft: string } }).input.draft).toBe('typing abc')
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    act(() => { b.wiring.setDraft('typing abc\nsecond line') })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
  })

  it('skips collapsed-composer guard wakes for streaming appends inside [data-chat-flow] while still expanding on sibling overlays', async () => {
    const b = mount(sessionSnapshotOf())
    const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!

    const viewHost = document.createElement('div')
    const chatFlow = document.createElement('div')
    chatFlow.setAttribute('data-chat-flow', '')
    viewHost.appendChild(chatFlow)
    scroller.appendChild(viewHost)

    let scrollTop = 1200
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 800 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    act(() => { fireEvent(scroller, new Event('scrollend')) })
    scrollTop = 900
    act(() => { fireEvent(scroller, new Event('scrollend')) })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const querySpy = vi.spyOn(scroller, 'querySelector')
    for (let i = 0; i < 5; i += 1) {
      const token = document.createElement('span')
      token.textContent = `chunk-${i}`
      chatFlow.appendChild(token)
    }
    await act(async () => { await Promise.resolve() })
    expect(querySpy).not.toHaveBeenCalled()
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const siblingWrapper = document.createElement('div')
    viewHost.appendChild(siblingWrapper)
    await act(async () => { await Promise.resolve() })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)

    const overlay = document.createElement('div')
    overlay.setAttribute('data-conversation-composer-overlay', '')
    siblingWrapper.appendChild(overlay)
    await act(async () => { await Promise.resolve() })
    expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('coalesces rapid scroll events per frame and avoids full-tree scroller.querySelector scans', () => {
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {})
    try {
      const b = mount(sessionSnapshotOf())
      const scroller = b.view.container.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const seat = b.view.container.querySelector<HTMLElement>('[data-composer-seat]')!
      const chatFlow = document.createElement('div')
      chatFlow.setAttribute('data-chat-flow', '')
      for (let i = 0; i < 20; i += 1) {
        const row = document.createElement('div')
        row.textContent = `message-${i}`
        chatFlow.appendChild(row)
      }
      scroller.appendChild(chatFlow)

      let scrollTop = 1200
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 800 })
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value },
      })

      const querySpy = vi.spyOn(scroller, 'querySelector')
      act(() => {
        fireEvent.scroll(scroller)
        fireEvent.scroll(scroller)
        fireEvent.scroll(scroller)
      })
      // Multiple scroll events within a single frame coalesce into one rAF callback.
      expect(rafQueue).toHaveLength(1)
      act(() => { rafQueue.splice(0).forEach(cb => cb(16)) })
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(false)

      scrollTop = 900
      act(() => {
        fireEvent.scroll(scroller)
        fireEvent.scroll(scroller)
      })
      expect(rafQueue).toHaveLength(1)
      act(() => { rafQueue.splice(0).forEach(cb => cb(32)) })
      expect(seat.hasAttribute('data-composer-collapsed')).toBe(true)
      expect(querySpy).not.toHaveBeenCalled()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it('keeps workspace controls before the fixed panel buttons and folds them into a keyboard menu on narrow rows', () => {
    const renderDesktopTrailing = (id?: string) => id === 'git-actions'
      ? <><button type="button">Branch</button><button type="button">Commit</button><button type="button">Git actions</button></>
      : id === 'panel-toggles'
        ? <button type="button" data-desktop-header-rightbar-btn="true">{id}</button>
        : <button type="button">{id}</button>
    const activeView = mount(sessionSnapshotOf(), undefined, undefined, { desktopTabs: true, renderDesktopTrailing })
    const toolbar = activeView.view.container.querySelector<HTMLElement>('[data-desktop-trailing-bar]')!
    const row = toolbar.parentElement!
    const buttons = () => within(toolbar).getAllByRole('button').map(el => el.textContent)
    expect(buttons()).toEqual(['Branch', 'Commit', 'Git actions', 'session-panel', 'panel-toggles'])
    act(() => fireResize(row, 480))
    expect(buttons()).toEqual(['', 'session-panel', 'panel-toggles'])
    const overflowBtn = within(toolbar).getByRole('button', { name: '工作区操作' })
    expect(document.querySelector('[data-desktop-header-overflow-menu]')).toBeNull()

    // Reopen via keyboard ArrowDown, move focus into menu, cycle items with arrows, and restore focus on Tab / Escape.
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    try {
      overflowBtn!.focus()
      fireEvent.keyDown(overflowBtn!, { key: 'ArrowDown' })
      const kbMenu = document.querySelector<HTMLElement>('[data-desktop-header-overflow-menu="true"]')
      expect(kbMenu).not.toBeNull()
      act(() => {
        for (const callback of rafCallbacks.splice(0)) callback(0)
      })
      const items = Array.from(kbMenu!.querySelectorAll<HTMLElement>('button:not(:disabled), [role="menuitem"]'))
      expect(items.length).toBeGreaterThanOrEqual(3)
      expect(document.activeElement).toBe(items[0])

      fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(items[1])
      fireEvent.keyDown(items[1]!, { key: 'ArrowUp' })
      expect(document.activeElement).toBe(items[0])
      fireEvent.keyDown(items[0]!, { key: 'End' })
      expect(document.activeElement).toBe(items.at(-1))
      fireEvent.keyDown(items.at(-1)!, { key: 'Home' })
      expect(document.activeElement).toBe(items[0])

      // Tab closes palette and returns focus to trigger button.
      fireEvent.keyDown(items[0]!, { key: 'Tab' })
      expect(document.querySelector('[data-desktop-header-overflow-menu="true"]')).toBeNull()
      expect(document.activeElement).toBe(overflowBtn)

      // Reopen and dismiss via Escape -> unmounts DOM cleanly and restores focus.
      fireEvent.click(overflowBtn!)
      expect(document.querySelector('[data-desktop-header-overflow-menu="true"]')).not.toBeNull()
      act(() => {
        for (const callback of rafCallbacks.splice(0)) callback(0)
      })
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(document.querySelector('[data-desktop-header-overflow-menu="true"]')).toBeNull()
      expect(document.activeElement).toBe(overflowBtn)
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }

    act(() => fireResize(row, 810))
    expect(buttons()).toEqual(['Branch', 'Commit', 'Git actions', 'session-panel', 'panel-toggles'])
    activeView.view.unmount()
    const heroView = mount(sessionSnapshotOf({ blank: true }), undefined, undefined, { desktopTabs: true, renderDesktopTrailing })
    expect(heroView.view.container.querySelector<HTMLElement>('[data-desktop-trailing-bar]')?.hidden).toBe(true)
    expect(heroView.view.container.querySelector('[data-desktop-header-overflow-btn="true"]')).toBeNull()
    expect(heroView.view.container.querySelector('[data-desktop-header-rightbar-btn="true"]')).toBeNull()
    expect(document.querySelector('[data-desktop-header-overflow-menu="true"]')).toBeNull()
  })

  it.each([false, true])('mounts header.actions even when viewTabsChrome is disabled (desktopTabs=%s)', (desktopTabs) => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      desktopTabs,
      viewTabsChrome: false,
    })
    expect(b.slotCalls).toContain('conversation.session.header.actions')
    expect(b.view.getAllByTestId('view-conversation.session.header.actions')).toHaveLength(1)
    expect(b.view.queryByRole('tablist')).toBeNull()

    const managed = mount(sessionSnapshotOf(), undefined, undefined, {
      desktopTabs,
      viewTabsChrome: false,
      summaryPresentation: { owner: 'plugin', title: 'Managed', composer: 'managed' },
    })
    expect(managed.slotCalls).not.toContain('conversation.session.header.actions')
  })

  it('keeps the panel controls without a workspace and omits the workspace menu', () => {
    const renderDesktopTrailing = (id?: string) => <button type="button">{id}</button>
    const noCwdView = mount(sessionSnapshotOf(), undefined, undefined, {
      desktopTabs: true,
      summaryCwd: '',
      renderDesktopTrailing,
    })
    const tools = noCwdView.view.container.querySelector<HTMLElement>('[data-desktop-trailing-bar]')!
    act(() => fireResize(tools.parentElement!, 380))
    expect(within(tools).getAllByRole('button').map(el => el.textContent)).toEqual(['session-panel', 'panel-toggles'])
  })

  it.each([
    { label: 'bot home', owner: 'dsh-bots:home' },
    { label: 'bot side chat', owner: 'dsh-bots:chat' },
    { label: 'legacy whale', owner: 'dsh-whale:assistant' },
  ])('omits Git and workspace overflow controls for $label sessions while keeping panel toggles', ({ owner }) => {
    const renderDesktopTrailing = (id?: string) => <button type="button">{id}</button>
    const botView = mount(sessionSnapshotOf(), undefined, undefined, {
      desktopTabs: true,
      summaryCwd: '/home/user/.whaleisle/bots/bot-1',
      summaryPresentation: { owner, title: '剁椒鱼头' },
      renderDesktopTrailing,
    })
    const tools = botView.view.container.querySelector<HTMLElement>('[data-desktop-trailing-bar]')!
    expect(within(tools).getAllByRole('button').map(el => el.textContent)).toEqual(['session-panel', 'panel-toggles'])
    act(() => fireResize(tools.parentElement!, 380))
    expect(within(tools).getAllByRole('button').map(el => el.textContent)).toEqual(['session-panel', 'panel-toggles'])
    expect(botView.view.container.querySelector('[data-desktop-header-overflow-btn="true"]')).toBeNull()
  })

  it('keeps Git controls for project sessions with an explicit workingDirectory', () => {
    const renderDesktopTrailing = (id?: string) => <button type="button">{id}</button>
    const projectView = mount(sessionSnapshotOf(), undefined, undefined, {
      desktopTabs: true,
      summaryCwd: '/app-data/projects/p1',
      summaryPresentation: { owner: 'project', title: 'Project', workingDirectory: '/repo' },
      renderDesktopTrailing,
    })
    const tools = projectView.view.container.querySelector<HTMLElement>('[data-desktop-trailing-bar]')!
    expect(within(tools).getAllByRole('button').map(el => el.textContent)).toEqual(['git-actions', 'session-panel', 'panel-toggles'])
  })
})
