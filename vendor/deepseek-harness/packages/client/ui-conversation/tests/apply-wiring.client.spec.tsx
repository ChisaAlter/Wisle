// @vitest-environment jsdom
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { describe, expect, it, vi } from 'vitest'
import {
  SlotTestRuntime, stubConfigForm, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  apply, inject, type ConversationHeaderInjected, type ConversationSessionHeaderInjected,
  type ConversationShellInjected, type ViewTab,
} from '@deepseek-ai/dsh-client-ui-conversation/client'

usePinnedBrowserLanguages('zh-CN')

const SID = 'session-1' as SessionId

async function bench(options: { declareConversation?: boolean } = {}) {
  const runtime = await SlotTestRuntime.create()
  await runtime.mount({ apply: installConnection })
  const developerTools = createSnapshotStore(true)
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: unknown, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
    }),
    openSession: vi.fn(),
  } as never)
  runtime.ctx.provide('configForms', { developerTools: { enabled: developerTools }, get: () => stubConfigForm().scope } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  if (options.declareConversation !== false) {
    await runtime.root.declare({
      'main': { kind: 'keyed', scope: 'root' },
      'settings.general.item': { kind: 'list', scope: 'root' },
      'settings.conversation.item': { kind: 'list', scope: 'root' },
      'settings.general.group.interaction.item': { kind: 'list', scope: 'root' },
    }, (_props: { renderSlot?: unknown }) => null)
  }
  const feature = await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  if (options.declareConversation !== false) runtime.renderRoot()
  return { runtime, feature, developerTools }
}

function entry(
  runtime: SlotTestRuntime,
  key: 'main.conversation' | 'conversation.session' | 'conversation.session.header',
) {
  return runtime.slots.entries(key)[0] as { store?: unknown; inject?: (...args: never[]) => unknown } | undefined
}

describe('target-neutral Conversation apply wiring', () => {
  it('hands every Session header the same in-memory View pins without restoring saved choices', async () => {
    localStorage.setItem('dsh.slot.manual-order.conversation.view.v1', JSON.stringify({ unpinned: ['trajectory'] }))
    try {
      const b = await bench()
      const header = b.runtime.slots.entries('conversation.session.header')[0]!
      type PinHooks = {
        hooks: { entryPins: ObservableSnapshot<readonly string[]>; entryActions: ObservableSnapshot<boolean> }
        setPinned: (id: string, pinned: boolean) => void
      }
      const inject = header.inject as (sessionId: SessionId) => PinHooks
      const injected = inject(SID)
      const first = injected.hooks.entryPins
      expect(first.getSnapshot()).toEqual([])
      expect(inject('session-2' as SessionId).hooks.entryPins).toBe(first)
      injected.setPinned('timeline', false)
      expect(first.getSnapshot()).toEqual(['timeline'])
      const actions = injected.hooks.entryActions
      const changed = vi.fn()
      actions.subscribe(changed)
      expect(actions.getSnapshot()).toBe(false)
      b.runtime.slots.register({ name: 'conversation.session.header.views.actions', id: 'probe' }, (() => null) as never)
      expect(actions.getSnapshot()).toBe(true)
      await vi.waitFor(() => { expect(changed).toHaveBeenCalled() })
      await b.runtime.dispose()
    } finally {
      localStorage.clear()
    }
  })

  it('hides only the Trajectory View while developer tools are disabled and restores it when enabled', async () => {
    const b = await bench()
    const header = b.runtime.slots.entries('conversation.session.header')[0]!
    const source = (header.inject!() as { hooks: { conversationViews: ObservableSnapshot<readonly ViewTab[]> } }).hooks.conversationViews
    for (const id of ['chat', 'trajectory', 'probe']) {
      b.runtime.slots.register({ name: 'conversation.view', id, label: id }, (() => null) as never)
    }
    await vi.waitFor(() => { expect(source.getSnapshot().map(tab => tab.id)).toEqual(['chat', 'trajectory', 'probe']) })
    b.developerTools.set(false)
    expect(source.getSnapshot().map(tab => tab.id)).toEqual(['chat', 'probe'])
    b.developerTools.set(true)
    expect(source.getSnapshot().map(tab => tab.id)).toEqual(['chat', 'trajectory', 'probe'])
    await b.runtime.dispose()
  })
  it('waits for the layout-owned conversation declaration before registering its subtree', async () => {
    const b = await bench({ declareConversation: false })
    expect(b.runtime.slots.entries('main')).toHaveLength(0)
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(0)

    await b.runtime.root.declare({
      'main': { kind: 'keyed', scope: 'root' },
      'settings.general.item': { kind: 'list', scope: 'root' },
      'settings.conversation.item': { kind: 'list', scope: 'root' },
      'settings.general.group.interaction.item': { kind: 'list', scope: 'root' },
    }, (_props: { renderSlot?: unknown }) => null)
    b.runtime.renderRoot()
    expect(b.runtime.slots.entries('main').map(row => row.options.key)).toEqual(['conversation'])
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(1)
    const shell = b.runtime.slots.spec('main.conversation') as { inject: ConversationShellInjected }
    expect(shell.inject.openWorkspace).toBeTypeOf('function')
    expect(shell).toEqual({ kind: 'single', scope: 'root', inject: shell.inject })
    expect(b.runtime.factoryOf('conversation.content').slots)
      .toMatchObject({ views: { scope: 'root' } })
    expect(b.runtime.slots.spec('conversation.session')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.runtime.slots.spec('conversation.view.resident')).toEqual({ kind: 'list', scope: 'root' })
    expect(b.runtime.slots.entries('conversation.session')).toHaveLength(1)
    expect(b.runtime.slots.entries('conversation.session.header')).toHaveLength(1)
    expect(b.runtime.slots.spec('conversation.header')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.runtime.slots.spec('conversation.header.leading')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.runtime.slots.entries('conversation.composer.bar')).toHaveLength(1)
    await b.runtime.dispose()
  })

  it('provides both action and assembly services without installing Chat', async () => {
    const b = await bench()
    expect(b.runtime.ctx.get('conversation')).toBeDefined()
    expect(b.runtime.ctx.get('uiConversation')).toBeDefined()
    expect(b.runtime.slots.entries('conversation.view')).toHaveLength(0)
    await b.runtime.dispose()
  })

  it('owns shell slots and shares only the Conversation store', async () => {
    const b = await bench()
    const session = entry(b.runtime, 'conversation.session')
    const header = entry(b.runtime, 'conversation.session.header')
    expect(entry(b.runtime, 'main.conversation')?.store).toBeUndefined()
    expect(b.runtime.factoryOf('conversation.content').store).toBeUndefined()
    expect(session?.store).toBeUndefined()
    expect(header?.store).toBeUndefined()
    await b.runtime.sessions.add({ id: SID })
    using _ref = b.runtime.sessions.retain(SID)
    const sessionInject = Reflect.apply(session!.inject!, undefined, [SID]) as {
      surfaceSession?: { resolve(id: SessionId): { conversationStore: unknown } | undefined }
    }
    const headerInject = Reflect.apply(header!.inject!, undefined, [SID]) as {
      hooks?: { store?: unknown }
    }
    const sharedStore = sessionInject.surfaceSession?.resolve(SID)?.conversationStore
    expect(sharedStore).toBeDefined()
    expect(headerInject.hooks?.store).toBe(sharedStore)
    expect(b.runtime.slots.spec('conversation.session.body'))
      .toEqual({ kind: 'chain', scope: 'session' })
    expect(b.runtime.slots.spec('conversation.composer'))
      .toEqual({ kind: 'chain', scope: 'session' })
    expect(b.runtime.slots.entries('settings.conversation.item').map(row => row.options.id))
      .toEqual(['composer-enter', 'next-prompt', 'custom-instructions'])
    await b.runtime.dispose()
  })

  it('binds a cached locale-aware View roster only to its shell entries', async () => {
    const b = await bench()
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    expect(b.runtime.ctx.uiSession.adapter.bindingSource(reference).getSnapshot().hooks.conversationViews).toBeUndefined()
    const header = b.runtime.slots.entries('conversation.session.header')[0]
    const source = (header?.inject?.() as {
      hooks: { conversationViews: ObservableSnapshot<readonly ViewTab[]> }
    } | undefined)?.hooks.conversationViews
    expect(source).toBeDefined()
    expect(source?.getSnapshot()).toBe(source?.getSnapshot())

    const disposeView = b.runtime.slots.register({
      name: 'conversation.view',
      id: 'probe',
      label: () => b.runtime.ctx.locale.getSnapshot().active,
    }, (() => null) as never)
    await vi.waitFor(() => {
      expect(source?.getSnapshot()).toEqual([{ id: 'probe', label: 'zh' }])
    })
    const chinese = source?.getSnapshot()

    b.runtime.ctx.locale.setLocale('en')
    expect(source?.getSnapshot()).toEqual([{ id: 'probe', label: 'en' }])
    expect(source?.getSnapshot()).not.toBe(chinese)

    disposeView()
    await vi.waitFor(() => { expect(source?.getSnapshot()).toEqual([]) })
    await b.runtime.dispose()
  })

  it('removes services, entries, and declarations with the plugin fiber', async () => {
    const b = await bench()
    await b.feature.dispose()
    expect(b.runtime.ctx.get('conversation')).toBeUndefined()
    expect(b.runtime.ctx.get('uiConversation')).toBeUndefined()
    expect(b.runtime.slots.entries('main')).toHaveLength(0)
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(0)
    expect(b.runtime.slots.spec('main.conversation')).toBeUndefined()
    expect(b.runtime.slots.spec('conversation.session.body')).toBeUndefined()
    expect(b.runtime.slots.spec('conversation.view')).toBeUndefined()
    await b.runtime.dispose()
  })

  it('wires shell mode, layout state and desktop controls into header slots', async () => {
    const b = await bench()
    const shellMode = createSnapshotStore({ mode: 'tabs' as const, capable: true, desktopTabs: true })
    const chrome = createSnapshotStore({ rightbarShown: true, terminalDrawerOpen: true })
    const renderDesktopTrailing = vi.fn((only?: string) => `slot:${only ?? 'all'}`)
    b.runtime.ctx.provide('layout', {
      shellMode,
      chrome,
      renderDesktopTrailing,
    } as never)

    const headerEntry = b.runtime.slots.entries('conversation.header')[0]!
    const rawHeader = headerEntry.inject?.()
    expect((rawHeader?.['hooks'] as ConversationHeaderInjected['hooks'] | undefined)?.shellMode).toBe(shellMode)

    const sessionHeaderEntry = b.runtime.slots.entries('conversation.session.header')[0]!
    const rawSessionHeader = Reflect.apply(
      sessionHeaderEntry.inject!,
      undefined,
      [SID, { setView: vi.fn() }],
    ) as Partial<ConversationSessionHeaderInjected>
    expect(rawSessionHeader.hooks?.shellMode).toBe(shellMode)
    expect(rawSessionHeader.hooks?.layoutChrome).toBe(chrome)
    expect(rawSessionHeader.renderDesktopTrailing?.('git-actions')).toBe('slot:git-actions')
    expect(renderDesktopTrailing).toHaveBeenCalledWith('git-actions')
    await b.runtime.dispose()
  })

  it('wires next-prompt model loading (excluding ACP) and requestNextPrompt force/skipped payload', async () => {
    const b = await bench()
    b.runtime.ctx.provide('remote.session', {
      modelCatalog: vi.fn(async () => ({
        ok: true,
        value: {
          groups: [
            { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
            { id: 'acp:claude', name: 'Claude ACP', models: [{ id: 'claude', name: 'Claude' }] },
            { id: 'provider-managed', name: 'Managed', models: [{ id: 'm1', name: 'M1', contextManagement: 'provider' }] },
          ],
        },
      })),
    } as never)

    const nextPromptEntry = b.runtime.slots.entries('settings.conversation.item')
      .find(row => row.options.id === 'next-prompt')!
    const nextPromptInjected = nextPromptEntry.inject!() as {
      hooks: { nextPromptModel: ObservableSnapshot<unknown> }
      setNextPromptModel: (value: { provider: string; model: string } | null) => void
      loadNextPromptModels: () => Promise<readonly { provider: string; model: string }[]>
    }
    expect(nextPromptInjected.hooks.nextPromptModel.getSnapshot()).toBeNull()
    expect(await nextPromptInjected.loadNextPromptModels()).toEqual([
      { provider: 'deepseek', providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'DeepSeek Chat' },
    ])

    await b.runtime.sessions.add({ id: SID })
    using _ref = b.runtime.sessions.retain(SID)
    const connection = b.runtime.ctx.get('connection') as { rpc: { call: (...args: unknown[]) => unknown } }
    const callSpy = vi.spyOn(connection.rpc, 'call').mockResolvedValue({
      ok: true,
      value: { turn: 1, seq: 10, text: '补充一个单测' },
    } as never)
    const composerEntry = b.runtime.slots.entries('conversation.composer.bar')[0]!
    const composerInjected = (composerEntry.inject as (id: SessionId) => {
      requestNextPrompt: (signal: AbortSignal, options?: { force?: boolean; skipped?: readonly string[] }) => Promise<unknown>
    })(SID)
    const controller = new AbortController()
    await expect(composerInjected.requestNextPrompt(controller.signal, { force: true, skipped: ['旧建议'] }))
      .resolves.toEqual({ turn: 1, seq: 10, text: '补充一个单测' })
    expect(callSpy).toHaveBeenCalledWith(
      '/api',
      'conversation.next-prompt',
      { sessionId: SID, force: true, skipped: ['旧建议'] },
      controller.signal,
    )
    await b.runtime.dispose()
  })
})
