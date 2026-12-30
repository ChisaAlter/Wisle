// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx'
import type { ShortcutCatalogEntry, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createSettingsShellStore } from '../src/client/shell-store.ts'
import { allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SettingsRootComponentProps } from '../src/client/shell-contract.ts'
import type { SettingsNavigation, SettingsNavigationSnapshot } from '../src/client/settings-navigation.ts'
import { SettingsRoot } from '../src/client/SettingsRoot.tsx'
import { resolveStaticSearchEntries } from '../src/client/settings-search-catalog.ts'
import { en, zh } from '../src/client/locales.ts'
import type { DesktopUpdateView } from '../src/types.ts'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { brandString } from '@deepseek-ai/dsh-brand'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

const scrollIntoView = vi.fn()
let scrollIntoViewDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
  scrollIntoView.mockClear()
})

afterEach(() => {
  cleanup()
  if (scrollIntoViewDescriptor === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  else Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Row = { id: string; order: number; label: string }
type Step = { id: string; order: number }
type TestNavigation = SettingsNavigation & { listeners: Set<() => void> }

function createNavigation(initial: SettingsNavigationSnapshot = { open: false, sectionId: undefined }): TestNavigation {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const notify = () => { for (const listener of [...listeners]) listener() }
  return {
    getSnapshot: () => snapshot,
    listeners,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    open: (sectionId) => {
      snapshot = { open: true, sectionId: sectionId === '' ? undefined : sectionId }
      notify()
    },
    close: () => {
      snapshot = { open: false, sectionId: undefined }
      notify()
    },
  }
}

/** Slot-content stand-ins: the shell renders whatever the seats contribute. */
const SEAT_CONTENT: Record<string, string> = {
  'settings.trigger': 'Settings',
  'settings.notice': 'Account notice',
  'settings.header': 'Settings Title',
  'settings.action': 'Open configuration file',
  'settings.close': 'Close',
}

type AttentionSnapshot = Parameters<Parameters<SettingsRootComponentProps['useSessionStatus']>[0]>[0]
type ConnectionSnapshot = Parameters<Parameters<SettingsRootComponentProps['useConnectionState']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: SettingsRootComponentProps['useSessionStatus'] = selector => selector(noAttention)

/** The renderer's portal into this test document, as a mounted Slot receives it. */
const Portal = createDocumentPortal(document)

function mount({
  shortcuts = [],
  wide = true,
  dictionary = en,
  connectionState = 'connected',
  desktopUpdate = { failed: false, opening: false },
  onboardingActive = true,
  navigation = createNavigation(),
  mainView = true,
  launcher = false,
  emptyLauncherSlot = false,
  rows = [
    { id: 'general', order: 0, label: 'General' },
    { id: 'models', order: 10, label: 'Models' },
    { id: 'agent-presets', order: 20, label: 'Agent presets' },
  ],
  steps = [
    { id: 'welcome', order: -100 },
    { id: 'credential', order: 0 },
  ],
  resolveSearchEntries,
  renderSection,
}: {
  shortcuts?: readonly ShortcutCatalogEntry[]
  wide?: boolean
  dictionary?: typeof en | typeof zh
  connectionState?: ConnectionSnapshot
  desktopUpdate?: DesktopUpdateView
  onboardingActive?: boolean
  navigation?: TestNavigation
  mainView?: boolean
  launcher?: boolean
  emptyLauncherSlot?: boolean
  rows?: Row[]
  steps?: Step[]
  resolveSearchEntries?: SettingsRootComponentProps['resolveSearchEntries']
  renderSection?: (id: string) => import('react').ReactNode
} = {}) {
  // Mutable row source standing in for the bound useSections hook; bump()
  // plays a ledger change through the same observable contract.
  let current = rows
  let currentConnectionState = connectionState
  const listeners = new Set<() => void>()
  const connectionListeners = new Set<() => void>()
  const reconnect = vi.fn()
  const openDesktopUpdate = vi.fn()
  const renderSlot = vi.fn(
    ((key: string, _owner: unknown, opts?: { only?: string; fallback?: import('react').ReactNode }) => {
      if (key === 'settings.launcher' && launcher) return <button type="button">Account</button>
      if (key === 'settings.launcher' && emptyLauncherSlot) return <div data-slot="settings.launcher" />
      return SEAT_CONTENT[key] ?? opts?.fallback
    }) as SettingsRootComponentProps['renderSlot'],
  )
  const renderFactorySlot = vi.fn(
    ((name: string, factoryProps: { id: string }) => {
      if (name !== 'settings.section.view') return null
      return renderSection ? renderSection(factoryProps.id) : <div data-testid={`section-${factoryProps.id}`} />
    }) as SettingsRootComponentProps['renderFactorySlot'],
  )
  const activeId = brandString<SessionId>('active-session')
  const sessions: SessionListState = {
    ids: [activeId],
    byId: {
      [activeId]: {
        id: activeId,
        displayTitle: 'Active',
        blank: onboardingActive,
        running: false,
        retainedBy: mainView ? { mainView: 1 } : {},
        updatedAt: 0,
      },
    },
    phase: 'ready', projectionsBySession: {},
  }
  const unusedHook = (() => { throw new Error('unused by SettingsRoot') }) as never
  const shell = createSettingsShellStore().create()
  const props: SettingsRootComponentProps = {
    useStore: bindSnapshotSelector(shell), actions: shell.actions,
    useShortcuts: select => select(shortcuts),
    useSessions: select => select(sessions),
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: unusedHook,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks({ portal: Portal }), ...themeHooks(),
    wide,
    reconnect,
    openSettings: (sectionId) => { navigation.open(sectionId) },
    closeSettings: () => { navigation.close() },
    resolveSearchEntries,
    useNavigation: (select) => {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => { force(n => n + 1) }
        return navigation.subscribe(listener)
      }, [navigation])
      return select(navigation.getSnapshot())
    },
    openDesktopUpdate,
    useDesktopUpdate: select => select(desktopUpdate),
    t: makeTranslate(dictionary),
    useConnectionState: (select) => {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => { force(n => n + 1) }
        connectionListeners.add(listener)
        return () => { connectionListeners.delete(listener) }
      }, [])
      return select(currentConnectionState)
    },
    useOnboardingSteps: select => select(steps),
    useLauncherOccupied: select => select(launcher),
    useSections: (select) => {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => { force(n => n + 1) }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }, [])
      return select(current)
    },
    renderSlot,
    renderFactorySlot,
  }
  const view = render(<SettingsRoot {...props} />)
  const bump = (next: Row[]) => {
    act(() => {
      current = next
      for (const fn of [...listeners]) fn()
    })
  }
  const setConnectionState = (next: typeof currentConnectionState) => {
    act(() => {
      currentConnectionState = next
      for (const fn of [...connectionListeners]) fn()
    })
  }
  const setDesktopUpdate = (next: DesktopUpdateView) => {
    desktopUpdate = next
    view.rerender(<SettingsRoot {...props} />)
  }
  const setWide = (next: boolean) => { view.rerender(<SettingsRoot {...props} wide={next} />) }
  const setShortcuts = (next: readonly ShortcutCatalogEntry[]) => {
    shortcuts = next
    view.rerender(<SettingsRoot {...props} />)
  }
  /** Turn the mounted Session blank, which is what makes an onboarding step appear. */
  const setOnboardingActive = (next: boolean) => {
    const session = sessions.byId[activeId]
    if (session === undefined) throw new Error('expected the mounted Session')
    act(() => { sessions.byId[activeId] = { ...session, blank: next } })
    view.rerender(<SettingsRoot {...props} />)
  }
  return {
    view, renderSlot, renderFactorySlot, bump, listeners, reconnect, openDesktopUpdate,
    setConnectionState, setDesktopUpdate, setShortcuts, setOnboardingActive, setWide, navigation,
  }
}

function openPanel(name = 'Settings') {
  const trigger = screen.getByRole('button', { name })
  trigger.focus()
  fireEvent.click(trigger)
  return trigger
}

describe('SettingsRoot trigger', () => {
  it('starts a different section at the top instead of inheriting the previous scroll offset', () => {
    mount()
    openPanel()
    const options = (section: string) => screen.getByTestId(`section-${section}`).parentElement!.parentElement!
    options('general').scrollTop = 320
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    expect(options('models').scrollTop).toBe(0)
    options('models').scrollTop = 120
    fireEvent.click(screen.getByRole('button', { name: 'General' }))
    expect(options('general').scrollTop).toBe(0)
  })

  it('keeps the scroll offset across a search that stays in the same section', () => {
    mount()
    openPanel()
    const options = () => screen.getByTestId('section-general').parentElement!.parentElement!
    options().scrollTop = 320
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'models' } })
    expect(options().hidden).toBe(true)
    fireEvent.change(search, { target: { value: '' } })
    expect(options().hidden).toBe(false)
    expect(options().scrollTop).toBe(320)
  })

  it('moves focus from a removed search result to its section in the navigation', () => {
    mount()
    openPanel()
    const search = screen.getByRole('searchbox')
    search.focus()
    fireEvent.change(search, { target: { value: 'Models' } })
    const result = within(screen.getByRole('region')).getByRole('button', { name: /Models/ })
    result.focus()
    scrollIntoView.mockClear()
    fireEvent.click(result)
    const selected = screen.getByRole('button', { name: 'Models' })
    expect(document.activeElement).toBe(selected)
    expect(selected.getAttribute('aria-current')).toBe('true')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  })

  it.each([true, false])('offers one shell update action without starting another release check when wide is %s', async (wide) => {
    const checkUpdate = vi.fn(async () => ({ status: 'available', latest: '1.0.1' }))
    vi.stubGlobal('shell', { checkUpdate })
    const mounted = mount({ wide, launcher: true,
      desktopUpdate: { failed: false, opening: false, presentation: { phase: 'available', version: '1.0.1' } } })
    await act(async () => {})
    expect(checkUpdate).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button')).toHaveLength(2)
    const update = screen.getByRole('button', { name: 'Update' })
    expect(update.textContent).toBe('')
    fireEvent.click(update)
    expect(mounted.openDesktopUpdate).toHaveBeenCalledOnce()
  })

  it.each([true, false])('uses the account launcher as the only Settings entry when wide is %s', async (wide) => {
    const { renderSlot, navigation, setConnectionState } = mount({ wide, launcher: true })
    const accountButton = screen.getByRole('button', { name: 'Account' })
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
    expect(renderSlot.mock.calls.some(call => call[0] === 'settings.trigger')).toBe(false)
    const deepLinkTrigger = document.querySelector<HTMLButtonElement>('[data-dsh-settings-trigger]')
    expect(deepLinkTrigger?.hidden).toBe(true)
    act(() => { deepLinkTrigger?.click() })
    expect(navigation.getSnapshot()).toEqual({ open: true, sectionId: undefined })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    const launcherCall = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
    act(() => { (launcherCall[1] as { openSettings: () => void }).openSettings() })
    expect(navigation.getSnapshot()).toEqual({ open: true, sectionId: undefined })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await vi.waitFor(() => { expect(document.activeElement).toBe(accountButton) })
    setConnectionState('disconnected')
    if (wide) expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
  })

  it('returns to the visible sidebar opener if Settings outlives a sidebar collapse', () => {
    const { renderSlot } = mount({ launcher: true })
    const launcher = screen.getByRole('button', { name: 'Account' })
    const opener = document.createElement('button')
    opener.setAttribute('data-sidebar-opener', '')
    document.body.append(opener)
    try {
      launcher.focus()
      const launcherCall = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
      act(() => { (launcherCall[1] as { openSettings: () => void }).openSettings() })
      launcher.parentElement!.setAttribute('data-dsh-frame-region', 'sidebar')
      launcher.parentElement!.setAttribute('inert', '')
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      expect(document.activeElement).toBe(opener)
    } finally { opener.remove() }
  })

  it('does not let the account launcher reclaim focus from another owner after Settings closes', async () => {
    const { renderSlot, navigation } = mount({ launcher: true })
    const accountButton = screen.getByRole('button', { name: 'Account' })
    const deepLinkTrigger = document.querySelector<HTMLButtonElement>('[data-dsh-settings-trigger]')
    act(() => { deepLinkTrigger?.click() })
    expect(navigation.getSnapshot()).toEqual({ open: true, sectionId: undefined })
    // Another surface takes the keyboard while Settings is retiring; the
    // launcher preference must not steal it back once passive effects flush.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    const other = document.createElement('button')
    other.textContent = 'Other owner'
    document.body.append(other)
    other.focus()
    try {
      await new Promise(resolve => { setTimeout(resolve, 0) })
      expect(document.activeElement).toBe(other)
      expect(document.activeElement).not.toBe(accountButton)
    } finally {
      other.remove()
    }
    const launcherCall = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
    act(() => { (launcherCall[1] as { openSettings: () => void }).openSettings() })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    // With no other owner, the launcher preference still applies.
    await vi.waitFor(() => { expect(document.activeElement).toBe(accountButton) })
  })

  it('shows installation instead of expected backend reconnection and restores connection feedback after failure', () => {
    const presentation = { phase: 'installing' as const, version: '1.0.1' }
    const f = mount({ dictionary: zh, connectionState: 'connecting',
      desktopUpdate: { failed: false, opening: false, presentation } })
    expect(screen.getByRole('button', { name: '正在准备重启…' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '正在重连' })).toBeNull()
    f.setDesktopUpdate({ failed: false, opening: false,
      presentation: { phase: 'error', version: presentation.version, failure: 'install' } })
    expect(screen.queryByRole('button', { name: '重试更新' })).toBeNull()
    expect(screen.getByRole('button', { name: '正在重连' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '正在准备重启…' })).toBeNull()
  })
  it.each([
    { column: 'expanded English', wide: true, dictionary: en, name: 'Settings' },
    { column: 'collapsed English', wide: false, dictionary: en, name: 'Settings' },
    { column: 'expanded Chinese', wide: true, dictionary: zh, name: '设置' },
    { column: 'collapsed Chinese', wide: false, dictionary: zh, name: '设置' },
  ])('uses the locale name and accepts keyboard-style activation for the $column trigger', ({
    wide, dictionary, name,
  }) => {
    const { renderSlot, navigation } = mount({ wide, dictionary })
    const trigger = screen.getByRole('button', { name })
    expect(trigger.getAttribute('aria-label')).toBe(name)
    expect(trigger.hasAttribute('data-dsh-settings-trigger')).toBe(true)
    expect(renderSlot).toHaveBeenCalledWith('settings.trigger', { wide })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    trigger.focus()
    fireEvent.click(trigger, { detail: 0 })
    expect(navigation.getSnapshot()).toEqual({ open: true, sectionId: undefined })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('button', { name, expanded: true })).toBeTruthy()
  })

  it('shows outage, retry progress, and a 1.2s recovery confirmation', () => {
    vi.useFakeTimers()
    const mounted = mount()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()

    mounted.setConnectionState('disconnected')
    const indicator = screen.getByRole('button', { name: 'Reconnect' })
    expect(indicator.textContent).toBe('')
    expect(indicator.hasAttribute('title')).toBe(false)
    expect(indicator.querySelector('svg')).toBeTruthy()
    fireEvent.click(indicator)
    expect(mounted.reconnect).toHaveBeenCalledOnce()

    mounted.setConnectionState('connecting')
    expect(screen.getByRole('button', { name: 'Reconnecting' })).toBeTruthy()

    // An attempt that resolves instantly still shows the connecting pill for
    // its 800ms minimum before the confirmation replaces it.
    mounted.setConnectionState('connected')
    expect(screen.queryByRole('status')).toBeNull()
    act(() => { vi.advanceTimersByTime(800) })
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    // The confirmation window is measured from visibility, not the transition.
    act(() => { vi.advanceTimersByTime(1_199) })
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    // The confirmation vacates the shared status position after 1.2 seconds.
    act(() => { vi.advanceTimersByTime(1) })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the attempt label steady through the hold and confirms for the full window after manual reconnect', () => {
    vi.useFakeTimers()
    const mounted = mount({ dictionary: zh })
    mounted.setConnectionState('connecting')
    const attempt = screen.getByRole('button', { name: '正在重连' })
    expect(attempt.textContent).toBe('')
    fireEvent.click(attempt)
    expect(mounted.reconnect).toHaveBeenCalledOnce()
    expect(attempt.getAttribute('aria-label')).toBe('正在重连')
    // An attempt that resolves mid-hold keeps its label until the hold ends.
    act(() => { vi.advanceTimersByTime(100) })
    mounted.setConnectionState('connected')
    expect(screen.getByRole('button', { name: '正在重连' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(700) })
    expect(screen.getByRole('status', { name: '已连接' })).toBeTruthy()
    // The full 1.2s confirmation follows the delayed appearance.
    act(() => { vi.advanceTimersByTime(1_199) })
    expect(screen.getByRole('status', { name: '已连接' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1) })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('skips the hold when the attempt already stayed visible long enough', () => {
    vi.useFakeTimers()
    const mounted = mount()
    mounted.setConnectionState('connecting')
    act(() => { vi.advanceTimersByTime(800) })
    mounted.setConnectionState('connected')
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1_200) })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('recovers quietly without flashing a checkmark for brief automatic reconnects or initial connect', () => {
    vi.useFakeTimers()
    const mounted = mount()
    mounted.setConnectionState('connecting')
    act(() => { vi.advanceTimersByTime(150) })
    mounted.setConnectionState('connected')
    expect(screen.queryByRole('button', { name: 'Reconnecting' })).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(screen.queryByRole('status')).toBeNull()

    cleanup()
    const initial = mount({ connectionState: 'connecting' })
    act(() => { vi.advanceTimersByTime(150) })
    initial.setConnectionState('connected')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows recovery confirmation after an automatic reconnect lingers past the silent grace threshold', () => {
    vi.useFakeTimers()
    const mounted = mount()
    mounted.setConnectionState('connecting')
    act(() => { vi.advanceTimersByTime(450) })
    mounted.setConnectionState('connected')
    expect(screen.getByRole('button', { name: 'Reconnecting' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(350) })
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1_200) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps one actionable connection status in the collapsed rail before restoring the update action', () => {
    vi.useFakeTimers()
    const mounted = mount({ wide: false, connectionState: 'disconnected',
      desktopUpdate: { failed: false, opening: false, presentation: { phase: 'available', version: '1.0.1' } } })
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(mounted.reconnect).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
    mounted.setConnectionState('connected')
    act(() => { vi.advanceTimersByTime(1_200) })
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    expect(mounted.openDesktopUpdate).toHaveBeenCalledOnce()
  })
})

describe('SettingsPanel chrome seats', () => {
  it('searches unvisited control copy via static metadata without hidden-mounting every section page and reveals the control on select', () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1 })
    const dicts: Record<string, Record<string, string>> = {
      'settings.theme': {
        'type.interface': '界面字体',
        'type.interfaceHint': '覆盖界面正文与控件字体。',
        'type.code': '代码字体',
        'type.codeHint': '用于代码块和行内代码。',
      },
    }
    const catalog = vi.fn((sectionIds: ReadonlySet<string>) => resolveStaticSearchEntries(sectionIds, (ns, key) => dicts[ns]?.[key]))
    const { renderFactorySlot } = mount({
      dictionary: zh,
      rows: [
        { id: 'general', order: 0, label: '常规' },
        { id: 'appearance', order: 5, label: '外观' },
        { id: 'models', order: 10, label: '模型' },
      ],
      resolveSearchEntries: catalog,
      renderSection: id => (id === 'appearance'
        ? (
          <div data-testid="section-appearance">
            <label data-testid="interface-font-block">
              <span>界面字体</span>
              <input value="" readOnly />
              <span>覆盖界面正文与控件字体。</span>
            </label>
          </div>
        )
        : <div data-testid={`section-${id}`} />),
    })
    openPanel(zh.trigger)
    expect(renderFactorySlot).toHaveBeenCalledTimes(1)
    expect(renderFactorySlot.mock.calls[0]?.[0]).toBe('settings.section.view')
    expect((renderFactorySlot.mock.calls[0]?.[1] as { id?: string } | undefined)?.id).toBe('general')
    expect(screen.queryByTestId('section-appearance')).toBeNull()
    expect(catalog).not.toHaveBeenCalled()
    renderFactorySlot.mockClear()

    // Query an unvisited Appearance control title ("界面字体"), not a page name.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '界面字体' } })
    expect(catalog).toHaveBeenCalledOnce()
    expect(renderFactorySlot).not.toHaveBeenCalled()
    expect(document.querySelector('[data-settings-index]')).toBeNull()
    const results = screen.getByRole('region', { name: zh['search.results'] })
    const hit = within(results).getByRole('button', { name: /界面字体/ })
    expect(hit.textContent).toContain('外观')
    expect(hit.textContent).toContain('覆盖界面正文与控件字体。')

    fireEvent.click(hit)
    expect(screen.getByTestId('section-appearance')).toBeTruthy()
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('re-centers a revealed setting if layout settles off-center and cancels pending rechecks on unmount', () => {
    const pendingFrames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 1
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextFrameId++
      pendingFrames.set(id, cb)
      return id
    })
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      pendingFrames.delete(id)
    })
    const flushFrame = () => {
      const callbacks = [...pendingFrames.values()]
      pendingFrames.clear()
      act(() => {
        for (const cb of callbacks) cb(0)
      })
    }
    const dicts: Record<string, Record<string, string>> = {
      'settings.theme': {
        'type.interface': '界面字体',
        'type.interfaceHint': '覆盖界面正文与控件字体。',
      },
    }
    const { view } = mount({
      dictionary: zh,
      rows: [
        { id: 'general', order: 0, label: '常规' },
        { id: 'appearance', order: 5, label: '外观' },
      ],
      resolveSearchEntries: sectionIds => resolveStaticSearchEntries(sectionIds, (ns, key) => dicts[ns]?.[key]),
      renderSection: id => (id === 'appearance'
        ? (
          <div data-testid="section-appearance">
            <label data-testid="interface-font-block">
              <span>界面字体</span>
              <input value="" readOnly />
              <span>覆盖界面正文与控件字体。</span>
            </label>
          </div>
        )
        : <div data-testid={`section-${id}`} />),
    })
    try {
      openPanel(zh.trigger)
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: '界面字体' } })
      const hit = within(screen.getByRole('region', { name: zh['search.results'] })).getByRole('button', { name: /界面字体/ })
      fireEvent.click(hit)

      const block = screen.getByTestId('interface-font-block')
      const page = block.closest('[class*="options"]') as HTMLElement
      Object.defineProperty(page, 'scrollHeight', { configurable: true, value: 2000 })
      Object.defineProperty(page, 'clientHeight', { configurable: true, value: 500 })
      Object.defineProperty(page, 'scrollTop', { configurable: true, value: 400 })
      vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
        top: 0, bottom: 500, left: 0, right: 600, width: 600, height: 500, x: 0, y: 0, toJSON: () => ({}),
      })
      // Simulate content-visibility: auto expanding above the target after the first scroll.
      let blockTop = 230
      vi.spyOn(block, 'getBoundingClientRect').mockImplementation(() => ({
        top: blockTop, bottom: blockTop + 40, left: 0, right: 500, width: 500, height: 40, x: 0, y: blockTop, toJSON: () => ({}),
      }))

      scrollIntoView.mockClear()
      flushFrame() // revealSetting
      flushFrame() // first scrollIntoView + schedule settle check
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center' })

      // Target drifts below the viewport once offscreen blocks lay out.
      blockTop = 620
      flushFrame() // first settle recheck detects drift and re-centers
      expect(scrollIntoView).toHaveBeenCalledTimes(2)
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center' })

      // Switching section cancels the remaining scheduled settle frame cleanly
      // (a new frame may be scheduled by the passive section-indexing effect for the new page).
      const settleFrameId = [...pendingFrames.keys()].at(-1)!
      expect(settleFrameId).toBeDefined()
      fireEvent.click(screen.getByRole('button', { name: '常规' }))
      expect(cancel).toHaveBeenCalledWith(settleFrameId)
      expect(pendingFrames.has(settleFrameId)).toBe(false)

      // Unmounting also cancels any pending settle frame cleanly.
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: '界面字体' } })
      fireEvent.click(within(screen.getByRole('region', { name: zh['search.results'] })).getByRole('button', { name: /界面字体/ }))
      flushFrame()
      flushFrame()
      const unmountSettleId = [...pendingFrames.keys()].at(-1)!
      expect(unmountSettleId).toBeDefined()
      view.unmount()
      expect(cancel).toHaveBeenCalledWith(unmountSettleId)
      expect(pendingFrames.size).toBe(0)
    } finally {
      raf.mockRestore()
      cancel.mockRestore()
    }
  })

  it('names the dialog via aria-labelledby pointing at the header seat node', () => {
    mount()
    openPanel()
    const dialog = screen.getByRole('dialog')
    const titleId = dialog.getAttribute('aria-labelledby')!
    expect(titleId).toBeTruthy()
    const title = document.getElementById(titleId)!
    expect(title.textContent).toBe('Settings Title')
    expect(screen.getByRole('dialog', { name: 'Settings Title' })).toBeTruthy()
  })

  it('names the close button through the visually-hidden close seat text', () => {
    mount()
    openPanel()
    const close = screen.getByRole('button', { name: 'Close' })
    expect(close.hasAttribute('aria-label')).toBe(false)
    expect(close.textContent).toContain('Close')
  })

  it('renders header actions before the shell-owned close control', () => {
    const { renderSlot } = mount()
    openPanel()
    expect(screen.getByText('Open configuration file')).toBeTruthy()
    expect(renderSlot).toHaveBeenCalledWith('settings.action', {})
  })
})

describe('SettingsPanel close paths', () => {
  it('closes via the header button and restores trigger focus', async () => {
    const { navigation } = mount()
    const trigger = openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(navigation.getSnapshot()).toEqual({ open: false, sectionId: undefined })
    await vi.waitFor(() => { expect(document.activeElement).toBe(trigger) })
  })

  it('closes via a mask click and restores trigger focus', async () => {
    const { navigation } = mount()
    const trigger = openPanel()
    const dialog = screen.getByRole('dialog')
    fireEvent.click(dialog.parentElement!.firstElementChild!)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(navigation.getSnapshot()).toEqual({ open: false, sectionId: undefined })
    await vi.waitFor(() => { expect(document.activeElement).toBe(trigger) })
  })

  it('closes via document-level Escape, restores trigger focus, and unhooks the listener', async () => {
    const { navigation } = mount()
    const trigger = openPanel()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(navigation.getSnapshot()).toEqual({ open: false, sectionId: undefined })
    await vi.waitFor(() => { expect(document.activeElement).toBe(trigger) })
    // Ignored while closed (listener removed with the panel) and non-Escape
    // keys are ignored while open.
    fireEvent.keyDown(document, { key: 'Escape' })
    openPanel()
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('lands focus on the active section when the dialog opens', () => {
    mount()
    openPanel()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'General' }))
  })

  it('opens above an existing body modal and gives the visible settings panel keyboard ownership', () => {
    mount()
    const closeReference = vi.fn()
    render(<Modal open title="Keyboard reference" closeLabel="Close reference" onClose={closeReference}>
      <button data-modal-autofocus>Reference control</button>
    </Modal>)
    const reference = screen.getByRole('dialog', { name: 'Keyboard reference' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reference control' }))
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    const settings = screen.getByRole('dialog', { name: 'Settings Title' })
    // The overlay sits in the application document portal's wrapper, a body child after the reference Modal.
    expect(settings.parentElement?.parentElement?.parentElement).toBe(document.body)
    expect(reference.parentElement!.compareDocumentPosition(settings.parentElement!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'General' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Settings Title' })).toBeNull()
    expect(closeReference).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reference control' }))
  })
})

describe('SettingsPanel navigation', () => {
  it('honors a service open request issued before mount and falls back for unknown or empty ids', () => {
    const navigation = createNavigation()
    navigation.open('skills')
    mount({
      navigation,
      rows: [
        { id: 'general', order: 0, label: 'General' },
        { id: 'skills', order: 10, label: 'Skills' },
      ],
    })
    expect(screen.getByRole('button', { name: 'Skills' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-skills')).toBeTruthy()

    act(() => { navigation.open('missing') })
    expect(screen.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-general')).toBeTruthy()
    act(() => { navigation.open('') })
    expect(screen.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('true')
  })

  it('projects rows, marks the first active, and renders only that section', () => {
    mount()
    openPanel()
    expect(screen.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: 'Models' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })

  it('gives every section a nav glyph, distinct for the ids the shell knows', () => {
    mount({
      rows: [
        { id: 'general', order: 0, label: 'General' },
        { id: 'models', order: 10, label: 'Models' },
        { id: 'agent-presets', order: 20, label: 'Agent presets' },
        { id: 'archived-sessions', order: 40, label: 'Archived sessions' },
        { id: 'remote-connection', order: 50, label: 'Remote connection' },
        { id: 'contributed', order: 60, label: 'Contributed' },
      ],
    })
    openPanel()
    // Each product glyph names its sprite symbol id in data-icon.
    const glyphs = ['General', 'Models', 'Agent presets', 'Archived sessions', 'Remote connection', 'Contributed']
      .map(name => screen.getByRole('button', { name }).querySelector('svg')?.getAttribute('data-icon'))

    expect(glyphs.every(glyph => glyph !== undefined && glyph !== '')).toBe(true)
    expect(new Set(glyphs.slice(0, 5)).size).toBe(5)
    expect(glyphs[4]).toBe('dsw-icon-remote-connection-outline-medium')
    expect(glyphs[5]).toBe(glyphs[0])
  })

  it('switches the rendered section on nav click', () => {
    const { navigation } = mount()
    openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    expect(navigation.getSnapshot()).toEqual({ open: true, sectionId: 'models' })
    expect(screen.getByRole('button', { name: 'Models' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-models')).toBeTruthy()
    expect(screen.queryByTestId('section-general')).toBeNull()
  })

  it('mounts onboarding steps in order and transfers ownership only on completion', () => {
    const { renderSlot } = mount()
    const first = renderSlot.mock.calls.find(call => call[0] === 'settings.onboarding')
    expect(first?.[1]).toMatchObject({ stepId: 'welcome' })
    expect(first?.[2]).toEqual({ only: 'welcome' })
    act(() => {
      (first?.[1] as { complete: () => void }).complete()
      ;(first?.[1] as { complete: () => void }).complete()
    })
    const onboardingCalls = renderSlot.mock.calls.filter(call => call[0] === 'settings.onboarding')
    const second = onboardingCalls.at(-1)
    expect(second?.[1]).toMatchObject({ stepId: 'credential' })
    expect(second?.[2]).toEqual({ only: 'credential' })

    act(() => {
      (second?.[1] as { openSection: (id: string) => void }).openSection('models')
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByTestId('section-models')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Models' }))
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest', inline: 'nearest' })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(document.activeElement)

    cleanup()
    const inactive = mount({ onboardingActive: false }).renderSlot.mock.calls
      .filter(call => call[0] === 'settings.onboarding')
    expect(inactive).toHaveLength(0)
  })

  it('takes the panel down when an onboarding step appears beneath it', () => {
    const { setOnboardingActive } = mount({ onboardingActive: false })
    openPanel()
    expect(screen.getByRole('dialog')).toBeDefined()

    // The step's overlay marks only #root inert, and the panel is portalled beside it.
    setOnboardingActive(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps onboarding active before a main Session is retained', () => {
    const { renderSlot } = mount({ mainView: false })

    expect(renderSlot.mock.calls.some(call => call[0] === 'settings.onboarding')).toBe(true)
  })

  it('paints no takeover chrome of its own around the mounted step', () => {
    // The chrome (mask, opaque stage, #root inert) belongs to the step via
    // the step-owned dialog surface — a mounted-but-deciding step that
    // renders null must show and block nothing (the reload white-flash fix;
    // onboarding-surface.spec.tsx pins the primitive's half).
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.append(appRoot)
    const { view } = mount()
    expect(view.container.querySelector('[class*="onboarding"]')).toBeNull()
    expect(document.body.querySelector('[class*="onboarding"]')).toBeNull()
    expect(appRoot.inert).not.toBe(true)
    view.unmount()
    appRoot.remove()
  })

  it('keeps the section it opened on when a row registers ahead of it', async () => {
    const general = { id: 'general', order: 0, label: 'General' }
    const account = { id: 'account', order: -10, label: 'Account' }
    const { bump } = mount({ rows: [general] })
    openPanel()
    expect(screen.getByTestId('section-general')).toBeTruthy()
    // A sign-in adds the account section in front of the list while the panel is open.
    bump([account, general])
    expect(screen.getByRole('button', { name: 'Account' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-general')).toBeTruthy()
    expect(screen.queryByTestId('section-account')).toBeNull()
    // Finish the retained exit before starting a fresh opening.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await vi.waitFor(() => { expect(screen.queryByTestId('section-general')).toBeNull() })
    openPanel()
    expect(screen.getByTestId('section-account')).toBeTruthy()
    // The section it opened on leaves: the panel shows the first remaining row.
    bump([general])
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })

  it('shows a requested section once it registers', () => {
    const general = { id: 'general', order: 0, label: 'General' }
    const { bump, renderSlot } = mount({ rows: [general], launcher: true })
    const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')
    act(() => { (launcher?.[1] as { openSettings: (id: string) => void }).openSettings('account') })
    // The requested section is not registered yet, so the first row stands in for it.
    expect(screen.getByTestId('section-general')).toBeTruthy()
    bump([{ id: 'account', order: -10, label: 'Account' }, general])
    expect(screen.getByTestId('section-account')).toBeTruthy()
  })

  it('falls back to the first row when the active entry unregisters', () => {
    const { bump } = mount()
    openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    bump([{ id: 'general', order: 0, label: 'General' }])
    expect(screen.queryByRole('button', { name: 'Models' })).toBeNull()
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })

  it('renders an empty content column and focuses the title when the ledger is empty', () => {
    const { renderFactorySlot } = mount({ rows: [] })
    openPanel()
    expect(document.activeElement).toBe(screen.getByText('Settings Title'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(renderFactorySlot).not.toHaveBeenCalled()
  })

  it('drops the ledger subscription on unmount', () => {
    const { view, listeners } = mount()
    expect(listeners.size).toBe(1)
    view.unmount()
    expect(listeners.size).toBe(0)
  })

  it('drops the Settings navigation subscription on unmount', () => {
    const { view, navigation } = mount()
    expect(navigation.listeners.size).toBe(1)
    view.unmount()
    expect(navigation.listeners.size).toBe(0)
  })
})

it('explicitly reopens one onboarding editor during an existing session', () => {
  const { renderSlot } = mount({ launcher: true, onboardingActive: false })
  const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')
  act(() => { (launcher?.[1] as { openOnboarding: (id: string) => void }).openOnboarding('credential') })
  const call = renderSlot.mock.calls.filter(call => call[0] === 'settings.onboarding').at(-1)
  expect(call?.[1]).toMatchObject({ stepId: 'credential', explicit: true })
  act(() => { (call?.[1] as { complete: () => void }).complete() })
  renderSlot.mockClear()
  expect(screen.queryByTestId('onboarding')).toBeNull()
})

it('opens Account from the contributed sidebar launcher', () => {
  const { renderSlot } = mount({ launcher: true, rows: [{ id: 'account', order: -10, label: 'Account' }] })
  const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
  expect(launcher[1]).toMatchObject({ settingsOpen: false })
  act(() => { (launcher[1] as { openSettings: () => void }).openSettings() })
  expect(screen.getByTestId('section-account')).toBeTruthy()
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Account' }).querySelector('svg')).not.toBeNull()
  expect(renderSlot.mock.calls.filter(call => call[0] === 'settings.launcher').at(-1)?.[1]).toMatchObject({ settingsOpen: true })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(renderSlot.mock.calls.filter(call => call[0] === 'settings.launcher').at(-1)?.[1]).toMatchObject({ settingsOpen: false })
})

it('opens the section requested by the contributed sidebar launcher', () => {
  const { renderSlot } = mount({
    launcher: true,
    rows: [{ id: 'general', order: 0, label: 'General' }, { id: 'account', order: 1, label: 'Account' }],
  })
  const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
  act(() => { (launcher[1] as { openSettings: (sectionId?: string) => void }).openSettings('account') })
  expect(screen.getByTestId('section-account')).toBeTruthy()
  expect(screen.queryByTestId('section-general')).toBeNull()
})

it('shows the effective settings binding on focus and exposes it to assistive technology', () => {
  mount({ shortcuts: [{ id: 'settings.open' as ShortcutCommandId, label: 'Open settings', aliases: [], keys: ['⌘', ','], aria: 'Meta+,', binding: { code: 'Comma', modifiers: ['meta'] }, modified: false, conflicts: [], issue: null }] })
  const trigger = screen.getByRole('button', { name: 'Settings' })
  expect(trigger.getAttribute('aria-keyshortcuts')).toBe('Meta+,')
  fireEvent.focus(trigger)
  expect(screen.getByRole('tooltip').getAttribute('aria-label')).toBe('Settings ⌘ ,')
})

it('passes current Settings key labels to the launcher and removes them when unbound', () => {
  const row: ShortcutCatalogEntry = { id: 'settings.open' as ShortcutCommandId, label: 'Open settings', aliases: [], keys: ['⌘', ','], aria: 'Meta+,', binding: { code: 'Comma', modifiers: ['meta'] }, modified: false, conflicts: [], issue: null }
  const { renderSlot, setShortcuts } = mount({ launcher: true, shortcuts: [row] })
  const launcher = () => renderSlot.mock.calls.filter(call => call[0] === 'settings.launcher').at(-1)?.[1]
  expect(launcher()).toMatchObject({ settingsShortcut: { keys: ['⌘', ','], aria: 'Meta+,' } })

  setShortcuts([{ ...row, keys: ['Ctrl', 'Shift', 'S'], aria: 'Control+Shift+S', binding: { code: 'KeyS', modifiers: ['control', 'shift'] }, modified: true }])
  expect(launcher()).toMatchObject({ settingsShortcut: { keys: ['Ctrl', 'Shift', 'S'], aria: 'Control+Shift+S' } })

  setShortcuts([{ ...row, keys: [], aria: undefined, binding: null, modified: true }])
  expect(launcher()).not.toHaveProperty('settingsShortcut')
})

it('renders the notice row before the launcher row and opens the requested section', () => {
  const { renderSlot } = mount({ rows: [{ id: 'general', order: 0, label: 'General' }, { id: 'account', order: 1, label: 'Account' }] })
  const notice = screen.getByText('Account notice').parentElement!
  expect(notice.nextElementSibling?.contains(screen.getByRole('button', { name: 'Settings' }))).toBe(true)
  const owner = renderSlot.mock.calls.find(call => call[0] === 'settings.notice')!
  act(() => { (owner[1] as { openSettings: (sectionId?: string) => void }).openSettings('account') })
  expect(screen.getByTestId('section-account')).toBeTruthy()
})

it('hides the notice row in the collapsed rail and keeps the same node', () => {
  const { setWide } = mount()
  const notice = screen.getByText('Account notice').parentElement!
  expect(notice.hidden).toBe(false)
  setWide(false)
  expect(screen.getByText('Account notice').parentElement).toBe(notice)
  expect(notice.hidden).toBe(true)
  setWide(true)
  expect(screen.getByText('Account notice').parentElement).toBe(notice)
  expect(notice.hidden).toBe(false)
})

it('renders fallback Settings trigger when launcher is unoccupied even if renderSlot returns an outlet', () => {
  const { renderSlot } = mount({ launcher: false, emptyLauncherSlot: true })
  expect(renderSlot.mock.calls.some(call => call[0] === 'settings.launcher')).toBe(false)
  expect(document.querySelector('[data-slot="settings.launcher"]')).toBeNull()
  const trigger = screen.getByRole('button', { name: 'Settings' })
  expect(trigger.hasAttribute('hidden')).toBe(false)
  fireEvent.click(trigger)
  expect(screen.getByTestId('section-general')).toBeTruthy()
})
