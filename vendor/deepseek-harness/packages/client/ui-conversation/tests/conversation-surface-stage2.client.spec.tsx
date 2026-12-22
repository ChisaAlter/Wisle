// @vitest-environment jsdom
import { memo, useEffect, type ReactNode } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render } from '@testing-library/react'
import {
  $createParagraphNode, $createTextNode, $getRoot, $setCompositionKey,
  SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG, UNDO_COMMAND,
} from 'lexical'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, sessionSnapshot as sessionFixture, themeHooks,
  SlotTestRuntime, stubConfigForm, syncedConfig, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  apply, inject, type ConversationController, type DraftAttachmentId,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { NextPromptModel } from '../src/client/input/next-prompt-model.ts'
import { ResidentComposerEditor } from '../src/client/input/editor/resident-editor.ts'
import { InputBar, type InputBarProps } from '../src/client/skeleton/InputBar.tsx'
import { createComposerFileIntake } from '../src/client/input/file-intake.ts'
import { DEFAULT_COMPOSER_BEAM_STYLE, DEFAULT_TYPING_FX_STYLE } from '../src/submission-settings.ts'
import { zh } from '../src/client/locales.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import './control-row-dom.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'stage2.embedded.probe': { kind: 'single'; scope: 'session' }
  }
}

usePinnedBrowserLanguages('zh-CN')

Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})

const sid = (id: string) => id as SessionId
const SA = sid('session-a')
const SB = sid('session-b')
const SBLANK = sid('session-blank')
const SE = sid('session-embedded')

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

function createShell() {
  const sink = vi.fn(() => Promise.resolve({ kind: 'success' as const }))
  const shell = new SessionInputShell({
    actx: {} as Context,
    defaultSink: sink,
    commandAttachments: {
      serialize: () => Promise.resolve([]),
      release: () => {},
      unsupportedNotice: token => `${token.trim()} unsupported`,
    },
  })
  return { shell, sink }
}

function makeInputBarProps(
  sessionId: SessionId | undefined,
  shell: SessionInputShell | undefined,
  overrides: Partial<InputBarProps> = {},
): InputBarProps {
  const sessionStore = createSnapshotStore(sessionFixture(sessionId ?? SA, { blank: false }))
  const sessionsStore = createSnapshotStore({
    ids: sessionId === undefined ? [] : [sessionId],
    byId: sessionId === undefined ? {} : {
      [sessionId]: { id: sessionId, displayTitle: sessionId, running: false, retainedBy: {}, blank: false, updatedAt: 1 },
    },
    phase: 'ready' as const,
    projectionsBySession: {},
  })
  const workspacesStore = createSnapshotStore({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: '/scratch',
    state: 'idle' as const, phase: 'ready' as const, error: null,
  })
  const absentInput = () => undefined
  const useInput = shell === undefined ? absentInput : bindSnapshotSelector(shell.state)
  const useNotices = shell === undefined
    ? bindSnapshotSelector(createSnapshotStore(null))
    : bindSnapshotSelector(shell.notices)
  const useLexicon = shell === undefined
    ? bindSnapshotSelector(createSnapshotStore(new Map()))
    : bindSnapshotSelector(shell.lexicon)

  return {
    sessionId,
    variant: 'composer',
    occurrence: 'main',
    SessionProvider: ({ children }) => children,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks(),
    useResource,
    useSession: sessionId === undefined ? (() => undefined) : bindSnapshotSelector(sessionStore),
    useSessions: bindSnapshotSelector(sessionsStore),
    useWorkspaces: bindSnapshotSelector(workspacesStore),
    usePanelInfo: (() => ({ panel: 'conversation' })) as never,
    useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
    useSessionRetainInfo: (() => undefined) as never,
    ...allowAllAccess,
    useProjection: (() => undefined) as never,
    useInput: useInput as never,
    inputActions: shell?.actions,
    keyboard: shell,
    addFiles: () => null,
    removeAttachment: (id) => { shell?.removeAttachment(id) },
    resolveDraftAttachments: ids => ids.map(id => ({
      kind: 'file' as const,
      id,
      file: new File([Uint8Array.of(1)], `${id}.txt`, { type: 'text/plain' }),
    })),
    retryFileUpload: undefined,
    registerFileIntake: createComposerFileIntake(),
    toggleCommandMenu: vi.fn(),
    stop: vi.fn(),
    retry: undefined,
    requestNextPrompt: undefined,
    useBusyEnter: bindSnapshotSelector(createSnapshotStore<'queue' | 'steer'>('queue')),
    useFileUploads: bindSnapshotSelector(createSnapshotStore({})),
    useNotices: useNotices as never,
    useLexicon: useLexicon as never,
    useMenuLauncher: bindSnapshotSelector(createSnapshotStore<string | null>(null)),
    useStopShortcut: bindSnapshotSelector(createSnapshotStore<readonly string[]>([])),
    useNextPrompt: sel => sel(false),
    useComposerBeam: sel => sel(false),
    useComposerBeamStyle: sel => sel(DEFAULT_COMPOSER_BEAM_STYLE),
    useComposerResize: sel => sel(false),
    useComposerResizeHeight: sel => sel(null),
    useComposerResizeWidth: sel => sel(null),
    useTypingFx: sel => sel(false),
    useTypingFxStyle: sel => sel(DEFAULT_TYPING_FX_STYLE),
    setComposerResizeSize: () => {},
    t: makeTranslate(zh, commonZh),
    renderSlot: (() => null) as InputBarProps['renderSlot'],
    renderSlotChain: ((_k: string, _o: object, opts?: { fallback?: unknown }) => opts?.fallback) as InputBarProps['renderSlotChain'],
    ...overrides,
  }
}

async function createFullWorkbenchBench(
  renderRoot?: (props: {
    renderSlot: (...args: unknown[]) => ReactNode
    renderFactorySlot: (...args: unknown[]) => ReactNode
    SessionProvider: (props: { session?: unknown; children?: ReactNode }) => ReactNode
  }) => ReactNode,
) {
  const runtime = await SlotTestRuntime.create()
  await runtime.mount({ apply: installConnection })
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async () => {}),
    openSession: vi.fn(),
    openNoDirectory: vi.fn(async () => {}),
  } as never)
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: createSnapshotStore(true) },
    get: () => stubConfigForm().scope,
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.root.declare({
    'main': { kind: 'keyed', scope: 'root' },
    'settings.general.item': { kind: 'list', scope: 'root' },
    'settings.conversation.item': { kind: 'list', scope: 'root' },
    'stage2.embedded.probe': { kind: 'single', scope: 'session' },
  }, (props) => (renderRoot !== undefined
    ? renderRoot(props as never)
    : props.renderSlot('main', {}, { entryKey: 'conversation' })))
  await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  await runtime.sessions.add({ id: SA, summary: { title: 'Session A', displayTitle: 'Session A', cwd: '/proj', blank: false } })
  await runtime.sessions.add({ id: SB, summary: { title: 'Session B', displayTitle: 'Session B', cwd: '/proj', blank: false } })
  await runtime.sessions.add({ id: SBLANK, summary: { title: 'Blank', displayTitle: 'Blank', cwd: '/proj', blank: true }, snapshot: { blank: true } })
  await runtime.sessions.add({ id: SE, summary: { title: 'Embedded', displayTitle: 'Embedded', cwd: '/proj', blank: false } })
  return runtime
}

describe('Stage 2 · Resident ConversationSurface, Resident Lexical Editor, Drafts, and SurfaceGeometry', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('keeps main skeleton DOM, header, content body, and contenteditable root identical with 0 remounts across session switches', async () => {
    const runtime = await createFullWorkbenchBench()
    try {
      const refA = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      const view = runtime.renderRoot()
      await act(async () => { await runtime.flush() })

      const rootEl = view.container.querySelector('[data-dsh-chat]')!
      const headerEl = view.container.querySelector('[data-dsh-header]')!
      const bodyEl = view.container.querySelector('[data-conversation-content]')!
      const scrollEl = view.container.querySelector('[data-conversation-scroll]')!
      const seatEl = view.container.querySelector('[data-composer-seat]')!
      const cardEl = view.container.querySelector('[data-composer-card]')!
      const editableEl = view.container.querySelector('[data-composer-input]')!

      expect(rootEl).not.toBeNull()
      expect(bodyEl.getAttribute('data-conversation-session')).toBe(SA)

      // Type a draft into session A through its shell (now delegated to the resident editor).
      const shellA = runtime.ctx.conversation.input.for(runtime.sessions.scope(SA)!)
      act(() => { shellA.setDraft('alpha draft') })
      expect(editableEl.textContent).toContain('alpha draft')

      // Switch main session A -> B.
      const refB = runtime.sessions.retain(SB, { source: 'mainView', facets: { conversation: true } })
      refA.release()
      await act(async () => { await runtime.flush() })

      expect(bodyEl.getAttribute('data-conversation-session')).toBe(SB)
      // Zero remounts across the entire ConversationSurface skeleton!
      expect(view.container.querySelector('[data-dsh-chat]')).toBe(rootEl)
      expect(view.container.querySelector('[data-dsh-header]')).toBe(headerEl)
      expect(view.container.querySelector('[data-conversation-content]')).toBe(bodyEl)
      expect(view.container.querySelector('[data-conversation-scroll]')).toBe(scrollEl)
      expect(view.container.querySelector('[data-composer-seat]')).toBe(seatEl)
      expect(view.container.querySelector('[data-composer-card]')).toBe(cardEl)
      expect(view.container.querySelector('[data-composer-input]')).toBe(editableEl)
      // Draft isolated: B starts empty, not polluted by A.
      expect(editableEl.textContent).toBe('')

      const shellB = runtime.ctx.conversation.input.for(runtime.sessions.scope(SB)!)
      act(() => { shellB.setDraft('beta draft') })
      expect(editableEl.textContent).toContain('beta draft')

      // Switch B -> A: zero remounts and A's draft is restored intact.
      const refA2 = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      refB.release()
      await act(async () => { await runtime.flush() })

      expect(bodyEl.getAttribute('data-conversation-session')).toBe(SA)
      expect(view.container.querySelector('[data-dsh-chat]')).toBe(rootEl)
      expect(view.container.querySelector('[data-composer-input]')).toBe(editableEl)
      expect(editableEl.textContent).toContain('alpha draft')

      refA2.release()
      await act(async () => { await runtime.flush() })
      // Dropping to no-session keeps the resident skeleton alive and clears editor text.
      expect(view.container.querySelector('[data-dsh-chat]')).toBe(rootEl)
      expect(view.container.querySelector('[data-composer-input]')).toBe(editableEl)
      expect(editableEl.textContent).toBe('')
    } finally {
      await runtime.dispose()
    }
  })

  it('calls Lexical setRootElement once on mount and 0 times across A -> B -> A switches while isolating drafts, attachments, and undo history', () => {
    const a = createShell()
    const b = createShell()
    a.shell.setDraft('draft A')
    b.shell.setDraft('draft B')
    a.shell.addAttachments(['att-a' as DraftAttachmentId])
    b.shell.addAttachments(['att-b' as DraftAttachmentId])

    const view = render(<InputBar {...makeInputBarProps(SA, a.shell)} />)
    const editable = view.container.querySelector<HTMLElement>('[data-composer-input]')!
    const residentLexical = a.shell.editor
    expect(residentLexical.getRootElement()).toBe(editable)
    expect(editable.textContent).toContain('draft A')

    // Push an undoable edit on A while mounted.
    act(() => {
      residentLexical.update(() => {
        const root = $getRoot()
        const p = $createParagraphNode()
        p.append($createTextNode('draft A edited'))
        root.clear()
        root.append(p)
      }, { discrete: true })
    })
    expect(a.shell.snapshot.draft).toBe('draft A edited')

    const setRootSpy = vi.spyOn(residentLexical, 'setRootElement')

    // Switch A -> B on the SAME resident InputBar.
    view.rerender(<InputBar {...makeInputBarProps(SB, b.shell)} />)
    expect(view.container.querySelector('[data-composer-input]')).toBe(editable)
    expect(setRootSpy).not.toHaveBeenCalled()
    expect(b.shell.editor).toBe(residentLexical)
    expect(editable.textContent).toContain('draft B')
    expect(b.shell.snapshot.attachmentIds).toEqual(['att-b'])
    // A is detached so background mutation on A does NOT touch B's resident DOM!
    act(() => { a.shell.setDraft('background A update') })
    expect(editable.textContent).toContain('draft B')
    expect(b.shell.snapshot.draft).toBe('draft B')

    // Switch B -> A: still 0 setRootElement calls, and A loads its fresh background update!
    view.rerender(<InputBar {...makeInputBarProps(SA, a.shell)} />)
    expect(view.container.querySelector('[data-composer-input]')).toBe(editable)
    expect(setRootSpy).not.toHaveBeenCalled()
    expect(editable.textContent).toContain('background A update')
    expect(a.shell.snapshot.attachmentIds).toEqual(['att-a'])

    // Undo on A still works without leaking B's text.
    act(() => { a.shell.editor.dispatchCommand(UNDO_COMMAND, undefined) })
    expect(editable.textContent).not.toContain('draft B')

    a.shell.dispose()
    b.shell.dispose()
  })

  it('settles active Chinese IME composition cleanly before switching sessions with 0 cross-session bleed', () => {
    const host = new ResidentComposerEditor()
    const rootEl = document.createElement('div')
    rootEl.setAttribute('contenteditable', 'true')
    document.body.appendChild(rootEl)
    host.editor.setRootElement(rootEl)

    const a = createShell()
    const b = createShell()
    a.shell.setDraft('你好')
    b.shell.setDraft('世界')

    try {
      host.bind(a.shell)
      rootEl.focus()
      rootEl.setAttribute('data-composer-composing', '')
      host.editor.update(() => {
        const firstText = $getRoot().getAllTextNodes()[0]
        if (firstText !== undefined) $setCompositionKey(firstText.getKey())
      }, { discrete: true })
      expect(host.editor.isComposing()).toBe(true)

      // Switch mid-IME composition from A -> B.
      host.bind(b.shell)

      expect(host.editor.isComposing()).toBe(false)
      expect(rootEl.hasAttribute('data-composer-composing')).toBe(false)
      expect(b.shell.snapshot.draft).toBe('世界')
      expect(a.shell.snapshot.draft).toBe('你好')
      expect(rootEl.textContent).toContain('世界')
      expect(rootEl.textContent).not.toContain('你好')
    } finally {
      host.dispose()
      a.shell.dispose()
      b.shell.dispose()
      rootEl.remove()
    }
  })

  it('preserves sidebar search focus across session switches', () => {
    const searchHost = document.createElement('div')
    searchHost.setAttribute('data-dsh-sidebar-search-bar', '')
    const searchInput = document.createElement('input')
    searchHost.appendChild(searchInput)
    document.body.appendChild(searchHost)

    const a = createShell()
    const b = createShell()
    try {
      const view = render(<InputBar {...makeInputBarProps(SA, a.shell)} />)
      searchInput.focus()
      expect(document.activeElement).toBe(searchInput)

      view.rerender(<InputBar {...makeInputBarProps(SB, b.shell)} />)
      expect(document.activeElement).toBe(searchInput)
    } finally {
      a.shell.dispose()
      b.shell.dispose()
      searchHost.remove()
    }
  })

  it('isolates NextPromptModel suggestions per (sessionId, turn) and aborts stale requests on switch', async () => {
    vi.useFakeTimers()
    const model = new NextPromptModel()
    const aborted: boolean[] = []
    const requestA = vi.fn((signal: AbortSignal) => new Promise<{ turn: number; seq: number; text: string }>((resolve) => {
      signal.addEventListener('abort', () => { aborted.push(true) })
      setTimeout(() => resolve({ turn: 1, seq: 10, text: 'Next for A' }), 50)
    }))
    const requestB = vi.fn(async () => ({ turn: 2, seq: 20, text: 'Next for B' }))

    // Historical idle open on A must NOT auto-dispatch.
    model.sync({ sessionId: SA, canSuggest: true, running: false, enabled: true, request: requestA })
    vi.advanceTimersByTime(300)
    expect(requestA).not.toHaveBeenCalled()

    // Observe live running: true -> false on A, then switch away to B while fetch is in flight.
    model.sync({ sessionId: SA, canSuggest: false, running: true, enabled: true, request: requestA })
    model.sync({ sessionId: SA, canSuggest: true, running: false, enabled: true, request: requestA })
    vi.advanceTimersByTime(200)
    expect(requestA).toHaveBeenCalledTimes(1)

    model.sync({ sessionId: SB, canSuggest: true, running: false, enabled: true, request: requestB })
    expect(aborted).toEqual([true])
    expect(model.state.getSnapshot().suggestion).toBeNull()

    // Live turn completion on B populates B's suggestion and accept returns its text once.
    model.sync({ sessionId: SB, canSuggest: false, running: true, enabled: true, request: requestB })
    model.sync({ sessionId: SB, canSuggest: true, running: false, enabled: true, request: requestB })
    await vi.advanceTimersByTimeAsync(200)
    expect(model.state.getSnapshot().suggestion?.text).toBe('Next for B')
    expect(model.accept(SB)).toBe('Next for B')
    expect(model.state.getSnapshot().suggestion).toBeNull()
    model.dispose()
  })

  it('exposes single-writer Drafts observe/apply/move transactions on ConversationController', async () => {
    const runtime = await createFullWorkbenchBench()
    try {
      using _refA = runtime.sessions.retain(SA)
      using _refB = runtime.sessions.retain(SB)
      const controller = runtime.ctx.get('conversation') as ConversationController
      const drafts = controller.drafts!
      expect(drafts).toBeDefined()

      const observed: string[] = []
      const stopObserve = drafts.observe(SA).subscribe(() => {
        observed.push(drafts.observe(SA).getSnapshot().text)
      })

      expect(drafts.apply(SA, { kind: 'replace', text: 'hello' })).toBe('applied')
      expect(drafts.apply(SA, { kind: 'prefill-if-empty', text: 'ignored' })).toBe('preserved')
      expect(drafts.apply(SA, { kind: 'append', text: 'world' })).toBe('applied')
      expect(drafts.observe(SA).getSnapshot().text).toBe('hello\nworld')
      expect(observed).toEqual(['hello', 'hello\nworld'])

      expect(drafts.move(SA, SB, 'replace')).toBe('applied')
      expect(drafts.observe(SA).getSnapshot().text).toBe('')
      expect(drafts.observe(SB).getSnapshot().text).toBe('hello\nworld')

      expect(drafts.apply(SB, { kind: 'clear' })).toBe('applied')
      expect(drafts.observe(SB).getSnapshot().text).toBe('')
      stopObserve()
    } finally {
      await runtime.dispose()
    }
  })

  it('supports embedded ConversationContent inside SessionProvider with independent ResidentComposerEditor and overlay takeover survival', async () => {
    let refEmbedded: unknown
    const runtime = await createFullWorkbenchBench(({ renderSlot, renderFactorySlot, SessionProvider }) => (
      <div>
        <div data-testid="main-host">{renderSlot('main', {}, { entryKey: 'conversation' })}</div>
        <div data-testid="embedded-host">
          <SessionProvider session={refEmbedded}>
            {renderFactorySlot('conversation.content', {
              variant: 'embedded',
              phase: 'active',
              hero: false,
              onWorkspaceSelected: async () => {},
            })}
          </SessionProvider>
        </div>
      </div>
    ))
    try {
      const refMain = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      const embeddedRef = runtime.sessions.retain(SE, { facets: { conversation: true } })
      refEmbedded = embeddedRef

      // Register a takeover chain entry on conversation.composer controlled by a toggle.
      let takeoverActive = false
      const disposeTakeover = runtime.slots.register({
        name: 'conversation.composer',
        id: 'test-approval-takeover',
        priority: 100,
        select: (owner: { sessionId?: SessionId }) => (takeoverActive && owner.sessionId === SA ? { ok: true } : null),
      }, () => <div data-testid="approval-takeover">Approval Takeover</div>)

      const view = runtime.renderRoot()
      await act(async () => { await runtime.flush() })

      const mainHost = view.getByTestId('main-host')
      const embeddedHost = view.getByTestId('embedded-host')
      const mainEditable = mainHost.querySelector('[data-composer-input]')!
      const embeddedEditable = embeddedHost.querySelector('[data-composer-input]')!
      expect(mainEditable).not.toBeNull()
      expect(embeddedEditable).not.toBeNull()
      expect(mainEditable).not.toBe(embeddedEditable)

      // Embedded surface resolves its SessionProvider session id via conversation.surface.scope bridge.
      expect(embeddedHost.querySelector('[data-conversation-content]')?.getAttribute('data-conversation-session')).toBe(SE)

      const shellMain = runtime.ctx.conversation.input.for(runtime.sessions.scope(SA)!)
      const shellEmbedded = runtime.ctx.conversation.input.for(runtime.sessions.scope(SE)!)
      act(() => {
        shellMain.setDraft('main text')
        shellEmbedded.setDraft('embedded text')
      })
      expect(mainEditable.textContent).toContain('main text')
      expect(embeddedEditable.textContent).toContain('embedded text')

      // Triggering an approval takeover hides fallback composer via display:none without unmounting its DOM!
      takeoverActive = true
      await act(async () => {
        await runtime.sessions.updateSessionSnapshot(SA, (s) => { s.running = true })
        await runtime.flush()
      })
      expect(view.queryByTestId('approval-takeover')).not.toBeNull()
      expect(mainHost.querySelector('[data-composer-input]')).toBe(mainEditable)

      takeoverActive = false
      await act(async () => {
        await runtime.sessions.updateSessionSnapshot(SA, (s) => { s.running = false })
        await runtime.flush()
      })
      expect(view.queryByTestId('approval-takeover')).toBeNull()
      expect(mainHost.querySelector('[data-composer-input]')).toBe(mainEditable)
      expect(mainEditable.textContent).toContain('main text')

      disposeTakeover()
      refMain.release()
      embeddedRef.release()
    } finally {
      await runtime.dispose()
    }
  })

  it('keeps resident ChatView shell, [data-dsh-composer], and [data-composer-input] strictly identical (0 remounts) across A -> B -> blank -> A in real scoped-slots', async () => {
    const runtime = await createFullWorkbenchBench()
    try {
      let chatMountCount = 0
      let chatUnmountCount = 0
      const observedStates: Array<{ sessionId: SessionId | undefined; active: boolean }> = []
      const ResidentChatProbe = (props: { sessionId: SessionId | undefined; active: boolean }) => {
        useEffect(() => {
          chatMountCount += 1
          return () => { chatUnmountCount += 1 }
        }, [])
        observedStates.push({ sessionId: props.sessionId, active: props.active })
        return (
          <div
            data-resident-chat-shell=""
            data-chat-session={props.sessionId ?? ''}
            data-chat-active={props.active ? 'true' : 'false'}
          />
        )
      }
      const disposeResidentChat = runtime.slots.register({
        name: 'conversation.view.resident',
        id: 'chat',
        order: 0,
        label: 'Chat',
      }, ResidentChatProbe as never)

      const refA = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      const view = runtime.renderRoot()
      await act(async () => { await runtime.flush() })

      const chatShellEl = view.container.querySelector('[data-resident-chat-shell]')!
      const residentViewWrap = view.container.querySelector<HTMLElement>('[data-conversation-resident-view]')!
      const composerEl = view.container.querySelector('[data-dsh-composer]')!
      const inputEl = view.container.querySelector('[data-composer-input]')!
      const cardEl = view.container.querySelector<HTMLElement>('[data-composer-card]')!
      const composerResidentWrap = view.container.querySelector('[data-composer-resident]')!
      const composerChainSlot = view.container.querySelector('[data-slot="conversation.composer"]')!

      expect(chatShellEl).not.toBeNull()
      expect(composerEl).not.toBeNull()
      expect(inputEl).not.toBeNull()
      expect(chatMountCount).toBe(1)
      expect(chatUnmountCount).toBe(0)
      expect(residentViewWrap.hidden).toBe(false)
      expect(chatShellEl.getAttribute('data-chat-session')).toBe(SA)
      expect(chatShellEl.getAttribute('data-chat-active')).toBe('true')
      // Composer bar sits in its permanent resident wrapper, OUTSIDE conversation.composer chain.
      expect(composerResidentWrap.contains(composerEl)).toBe(true)
      expect(composerChainSlot.contains(composerEl)).toBe(false)

      // 1) Switch A -> B: 0 remounts of ChatView shell, composer, and Lexical input.
      const refB = runtime.sessions.retain(SB, { source: 'mainView', facets: { conversation: true } })
      refA.release()
      await act(async () => { await runtime.flush() })

      expect(view.container.querySelector('[data-resident-chat-shell]')).toBe(chatShellEl)
      expect(view.container.querySelector('[data-dsh-composer]')).toBe(composerEl)
      expect(view.container.querySelector('[data-composer-input]')).toBe(inputEl)
      expect(chatShellEl.getAttribute('data-chat-session')).toBe(SB)
      expect(chatShellEl.getAttribute('data-chat-active')).toBe('true')
      expect(residentViewWrap.hidden).toBe(false)
      expect(chatMountCount).toBe(1)
      expect(chatUnmountCount).toBe(0)

      // 2) Switch B -> blank: 0 remounts, ChatView hidden via CSS/hidden (not unmounted),
      //    and 0 synchronous getBoundingClientRect calls on composer card during hero transition.
      const rectSpy = vi.spyOn(cardEl, 'getBoundingClientRect')
      const refBlank = runtime.sessions.retain(SBLANK, { source: 'mainView', facets: { conversation: true } })
      refB.release()
      await act(async () => { await runtime.flush() })

      expect(rectSpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('[data-resident-chat-shell]')).toBe(chatShellEl)
      expect(view.container.querySelector('[data-dsh-composer]')).toBe(composerEl)
      expect(view.container.querySelector('[data-composer-input]')).toBe(inputEl)
      expect(chatShellEl.getAttribute('data-chat-session')).toBe(SBLANK)
      expect(chatShellEl.getAttribute('data-chat-active')).toBe('false')
      expect(residentViewWrap.hidden).toBe(true)
      expect(chatMountCount).toBe(1)
      expect(chatUnmountCount).toBe(0)

      // 3) Switch blank -> A: 0 remounts and ChatView returns active with the exact same DOM node.
      const refA2 = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      refBlank.release()
      await act(async () => { await runtime.flush() })

      expect(view.container.querySelector('[data-resident-chat-shell]')).toBe(chatShellEl)
      expect(view.container.querySelector('[data-dsh-composer]')).toBe(composerEl)
      expect(view.container.querySelector('[data-composer-input]')).toBe(inputEl)
      expect(chatShellEl.getAttribute('data-chat-session')).toBe(SA)
      expect(chatShellEl.getAttribute('data-chat-active')).toBe('true')
      expect(residentViewWrap.hidden).toBe(false)
      expect(chatMountCount).toBe(1)
      expect(chatUnmountCount).toBe(0)
      expect(observedStates.length).toBeGreaterThanOrEqual(4)

      disposeResidentChat()
      refA2.release()
    } finally {
      await runtime.dispose()
    }
  })

  it('satisfies Stage 2 zero-residue checks (#10~13, #20, #22, #30, #36)', () => {
    const read = (rel: string) => readFileSync(
      resolve(process.cwd(), 'packages/client/ui-conversation/src/client', rel),
      'utf8',
    )
    const applySrc = read('apply.ts')
    const slotsSrc = read('contract/slots.ts')
    const mainPanelSrc = read('skeleton/ConversationMainPanel.tsx')
    const contentSrc = read('skeleton/ConversationContent.tsx')
    const inputBarSrc = read('skeleton/InputBar.tsx')
    const cssSrc = read('skeleton/ConversationRoot.module.css')

    // #10, #11, #12: root scope for main skeleton
    expect(applySrc).not.toMatch(/main\.conversation'.{0,80}session-maybe/s)
    expect(slotsSrc).not.toMatch(/main\.conversation'.{0,80}session-maybe/s)
    expect(applySrc).not.toMatch(/name:\s*'conversation\.content',\s*scope:\s*'session-maybe'/s)
    expect(applySrc).not.toMatch(/conversation\.composer\.bar'.{0,90}session-maybe/s)
    expect(slotsSrc).not.toMatch(/conversation\.composer\.bar'.{0,90}session-maybe/s)
    // #13: no duplicate const shellPhase =
    expect(mainPanelSrc).not.toContain('const shellPhase =')
    expect(contentSrc).not.toContain('const shellPhase =')
    // #20: no centerSizes / expandedHeights / readCenterSize
    expect(contentSrc).not.toMatch(/centerSizes|expandedHeights|readCenterSize\(/)
    // #22: no scanNonFlowScrollerFlags / observeNonFlowTree
    expect(contentSrc).not.toMatch(/scanNonFlowScrollerFlags|observeNonFlowTree/)
    // #30: no InputBar component-level next-prompt refs
    expect(inputBarSrc).not.toMatch(/cachedPrompt|idleSettledPrompt|regenerateController/)
    // #36: no startsWith('cloud:') leakage in ui-conversation
    expect(contentSrc).not.toContain("startsWith('cloud:')")
    // SurfaceGeometry CSS contract with stage3-viewport: --dsh-composer-reserve inherits
    expect(cssSrc).toMatch(/@property --dsh-composer-reserve\s*\{[^}]*inherits:\s*true;/s)
  })

  it('skips DOM selection sync and scrollIntoView during ResidentComposerEditor session switches and restores selection on next rAF when focused', () => {
    const host = new ResidentComposerEditor()
    const rootEl = document.createElement('div')
    rootEl.setAttribute('contenteditable', 'true')
    document.body.appendChild(rootEl)
    host.editor.setRootElement(rootEl)
    rootEl.focus()

    const a = createShell()
    const b = createShell()
    const emptyA = createShell()
    const emptyB = createShell()
    a.shell.setDraft('draft alpha')
    b.shell.setDraft('draft beta')

    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const observedTags: ReadonlySet<string>[] = []
    const unregister = host.editor.registerUpdateListener(({ tags }) => {
      observedTags.push(new Set(tags))
    })

    try {
      // Empty-to-empty switch: 0 Lexical updates / 0 DOM churn / 0 importDetachedSnapshot on warm empty detach
      const importSpyA = vi.spyOn(emptyA.shell, 'importDetachedSnapshot')
      const importSpyB = vi.spyOn(emptyB.shell, 'importDetachedSnapshot')
      observedTags.length = 0
      host.bind(emptyA.shell)
      host.bind(emptyB.shell)
      host.bind(emptyA.shell)
      expect(observedTags.length).toBe(0)
      expect(importSpyA).not.toHaveBeenCalled()
      expect(importSpyB).not.toHaveBeenCalled()
      importSpyA.mockRestore()
      importSpyB.mockRestore()

      // First non-empty bind (parsed JSON path): SKIP_DOM_SELECTION_TAG skips updateDOMSelection & scrollIntoView
      observedTags.length = 0
      host.bind(a.shell)
      expect(observedTags.length).toBeGreaterThan(0)
      expect(observedTags.every(tags => tags.has(SKIP_DOM_SELECTION_TAG))).toBe(true)
      expect(a.shell.snapshot.draft).toBe('draft alpha')

      // Switch A -> B (parsed JSON path)
      observedTags.length = 0
      host.bind(b.shell)
      expect(observedTags.length).toBeGreaterThan(0)
      expect(observedTags.every(tags => tags.has(SKIP_DOM_SELECTION_TAG))).toBe(true)
      expect(b.shell.snapshot.draft).toBe('draft beta')

      // Switch B -> A (restoreSnapshot cached path)
      observedTags.length = 0
      rafQueue.length = 0
      host.bind(a.shell)
      expect(observedTags.length).toBeGreaterThan(0)
      expect(observedTags.every(tags => tags.has(SKIP_DOM_SELECTION_TAG))).toBe(true)
      expect(a.shell.snapshot.draft).toBe('draft alpha')

      // Focused editor schedules next-frame selection restore without scrollIntoView
      expect(rafQueue.length).toBe(1)
      observedTags.length = 0
      rafQueue[0]!(16)
      if (observedTags.length > 0) {
        expect(observedTags.every(tags => tags.has(SKIP_SCROLL_INTO_VIEW_TAG))).toBe(true)
      }
    } finally {
      unregister()
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
      host.dispose()
      a.shell.dispose()
      b.shell.dispose()
      emptyA.shell.dispose()
      emptyB.shell.dispose()
      rootEl.remove()
    }
  })

  it('keeps inspectCall and inspectRequest references stable for conversation.view.resident across switches without re-rendering parked memo slots', async () => {
    const SC = sid('session-c')
    const runtime = await createFullWorkbenchBench()
    try {
      await runtime.sessions.add({ id: SC, summary: { title: 'Session C', displayTitle: 'Session C', cwd: '/proj', blank: false } })

      const devTools = runtime.ctx.configForms.developerTools.enabled as unknown as { set(next: boolean): void }
      const removeDefinition = runtime.ctx.uiConversation.views.register({
        target: 'trajectory',
        accepts: ['tool-call', 'request'],
        create: () => ({ empty: null, replace: () => null, apply: () => null }),
      })

      const nonResidentCalls: Array<{
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
      }> = []
      const removeTrajectory = runtime.slots.register({
        name: 'conversation.view',
        id: 'trajectory',
        order: 10,
        label: 'Trajectory',
      }, ((props: {
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
      }) => {
        nonResidentCalls.push({ inspectCall: props.inspectCall, inspectRequest: props.inspectRequest })
        return <div data-testid="trajectory-probe" />
      }) as never)

      const customViewCalls: Array<{
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
      }> = []
      const removeCustomView = runtime.slots.register({
        name: 'conversation.view',
        id: 'custom-view',
        order: 20,
        label: 'Custom',
      }, ((props: {
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
      }) => {
        customViewCalls.push({ inspectCall: props.inspectCall, inspectRequest: props.inspectRequest })
        return <div data-testid="custom-view-probe" />
      }) as never)

      const slotRenders = new Map<SessionId, number>()
      const ParkedMemoSlot = memo(function ParkedMemoSlot(props: {
        slotSessionId: SessionId
        slotActive: boolean
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
        viewRequest: unknown
        openView: unknown
        completeViewRequest: unknown
      }) {
        slotRenders.set(props.slotSessionId, (slotRenders.get(props.slotSessionId) ?? 0) + 1)
        return <div data-parked-slot={props.slotSessionId} data-active={props.slotActive ? 'true' : 'false'} />
      })

      const residentObserved: Array<{
        sessionId: SessionId | undefined
        active: boolean
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
      }> = []
      const visitedIds: SessionId[] = []
      const disposeResidentChat = runtime.slots.register({
        name: 'conversation.view.resident',
        id: 'chat',
        order: 0,
        label: 'Chat',
      }, ((props: {
        sessionId: SessionId | undefined
        active: boolean
        inspectCall: ((callId: string) => void) | undefined
        inspectRequest: ((turn: number, step: number) => void) | undefined
        viewRequest: unknown
        openView: unknown
        completeViewRequest: unknown
      }) => {
        residentObserved.push({
          sessionId: props.sessionId,
          active: props.active,
          inspectCall: props.inspectCall,
          inspectRequest: props.inspectRequest,
        })
        if (props.active && props.sessionId !== undefined && !visitedIds.includes(props.sessionId)) {
          visitedIds.push(props.sessionId)
        }
        const { sessionId: _sid, active: _act, ...stableProps } = props
        return (
          <div data-resident-pool="">
            {visitedIds.map(id => (
              <ParkedMemoSlot
                key={id}
                {...stableProps}
                slotSessionId={id}
                slotActive={props.active && props.sessionId === id}
                viewRequest={props.active && props.sessionId === id ? props.viewRequest : null}
              />
            ))}
          </div>
        )
      }) as never)

      const sessionInject = runtime.slots.entries('conversation.session')[0]!.inject!(SA) as {
        surfaceSession: {
          resolve(id: SessionId): {
            conversationStore: {
              getSnapshot(): { view: string | null; viewRequest: unknown }
              actions: { setView(view: string): void }
            }
          } | undefined
        }
      }

      const keepB = runtime.sessions.retain(SB)
      const refA = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      const view = runtime.renderRoot()
      await act(async () => { await runtime.flush() })

      const initialInspectCall = residentObserved.at(-1)?.inspectCall
      const initialInspectRequest = residentObserved.at(-1)?.inspectRequest
      expect(initialInspectCall).toBeTypeOf('function')
      expect(initialInspectRequest).toBeTypeOf('function')

      // Visit SC, then SB so SC remains parked behind memo while switching SB -> SA -> SBLANK -> SA.
      const refC = runtime.sessions.retain(SC, { source: 'mainView', facets: { conversation: true } })
      refA.release()
      await act(async () => { await runtime.flush() })

      const refB = runtime.sessions.retain(SB, { source: 'mainView', facets: { conversation: true } })
      refC.release()
      await act(async () => { await runtime.flush() })

      const scRendersBeforeSwitches = slotRenders.get(SC) ?? 0

      // Switch SB -> SA -> SBLANK -> SA
      const refA2 = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      refB.release()
      await act(async () => { await runtime.flush() })

      const refBlank = runtime.sessions.retain(SBLANK, { source: 'mainView', facets: { conversation: true } })
      refA2.release()
      await act(async () => { await runtime.flush() })

      const refA3 = runtime.sessions.retain(SA, { source: 'mainView', facets: { conversation: true } })
      refBlank.release()
      await act(async () => { await runtime.flush() })

      expect(slotRenders.get(SC)).toBe(scRendersBeforeSwitches)
      for (const entry of residentObserved) {
        expect(entry.inspectCall).toBe(initialInspectCall)
        expect(entry.inspectRequest).toBe(initialInspectRequest)
      }

      // Calling the stable wrappers routes to the active session's store and switches non-resident view cleanly.
      act(() => { initialInspectCall?.('call-a') })
      await act(async () => { await runtime.flush() })
      const storeA = sessionInject.surfaceSession.resolve(SA)!.conversationStore
      const storeB = sessionInject.surfaceSession.resolve(SB)!.conversationStore
      expect(storeA.getSnapshot().view).toBe('trajectory')
      expect(storeA.getSnapshot().viewRequest).toEqual({ view: 'trajectory', focus: { kind: 'tool-call', callId: 'call-a' } })
      expect(storeB.getSnapshot().viewRequest).toBeNull()
      expect(view.queryByTestId('trajectory-probe')).not.toBeNull()
      expect(nonResidentCalls.at(-1)?.inspectCall).toBeTypeOf('function')
      expect(nonResidentCalls.at(-1)?.inspectRequest).toBeTypeOf('function')

      // Switch back to chat on SA, then switch to SB and invoke the same stable wrapper references.
      act(() => { storeA.actions.setView('chat') })
      await act(async () => { await runtime.flush() })
      const refB2 = runtime.sessions.retain(SB, { source: 'mainView', facets: { conversation: true } })
      refA3.release()
      await act(async () => { await runtime.flush() })

      act(() => { initialInspectRequest?.(2, 1) })
      await act(async () => { await runtime.flush() })
      expect(storeB.getSnapshot().view).toBe('trajectory')
      expect(storeB.getSnapshot().viewRequest).toEqual({ view: 'trajectory', focus: { kind: 'request', turn: 2, step: 1 } })

      // Verify conversation.session.body takeover keeps non-resident fallback semantics intact.
      let takeoverActive = true
      const disposeBodyTakeover = runtime.slots.register({
        name: 'conversation.session.body',
        id: 'test-body-takeover',
        priority: 100,
        select: () => (takeoverActive ? { ok: true } : null),
      }, () => <div data-testid="body-takeover-probe" />)
      await act(async () => { await runtime.flush() })
      expect(view.queryByTestId('body-takeover-probe')).not.toBeNull()
      expect(view.queryByTestId('trajectory-probe')).toBeNull()
      takeoverActive = false
      disposeBodyTakeover()
      await act(async () => { await runtime.flush() })
      expect(view.queryByTestId('trajectory-probe')).not.toBeNull()

      // Toggling developerTools switches inspectCall/inspectRequest between undefined and stable functions
      // on both resident and non-resident views.
      act(() => { storeB.actions.setView('custom-view') })
      await act(async () => { await runtime.flush() })
      expect(view.queryByTestId('custom-view-probe')).not.toBeNull()
      expect(customViewCalls.at(-1)?.inspectCall).toBeTypeOf('function')
      expect(customViewCalls.at(-1)?.inspectRequest).toBeTypeOf('function')

      act(() => { devTools.set(false) })
      await act(async () => { await runtime.flush() })
      expect(residentObserved.at(-1)?.inspectCall).toBeUndefined()
      expect(residentObserved.at(-1)?.inspectRequest).toBeUndefined()
      expect(customViewCalls.at(-1)?.inspectCall).toBeUndefined()
      expect(customViewCalls.at(-1)?.inspectRequest).toBeUndefined()

      act(() => { devTools.set(true) })
      await act(async () => { await runtime.flush() })
      expect(residentObserved.at(-1)?.inspectCall).toBe(initialInspectCall)
      expect(residentObserved.at(-1)?.inspectRequest).toBe(initialInspectRequest)
      expect(customViewCalls.at(-1)?.inspectCall).toBeTypeOf('function')
      expect(customViewCalls.at(-1)?.inspectRequest).toBeTypeOf('function')

      disposeResidentChat()
      removeCustomView()
      removeTrajectory()
      removeDefinition()
      await act(async () => { await runtime.flush() })
      refB2.release()
      keepB.release()
    } finally {
      await runtime.dispose()
    }
  })
})
