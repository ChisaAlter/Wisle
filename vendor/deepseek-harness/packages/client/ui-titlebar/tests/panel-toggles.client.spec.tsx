// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { WorkspaceSnapshot as WorkspaceListState } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { PanelTogglesProps } from '../src/client/PanelToggles.tsx'
import { PanelToggles, resolveTitlebarShortcut } from '../src/client/PanelToggles.tsx'
import { en } from '../src/client/locales.ts'
const panelInfoStub = ((selector: (s: unknown) => unknown) => selector({ activePanelId: null })) as never
const resourceStub = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never


const t: PanelTogglesProps['t'] = key => (en as Record<string, string>)[key] ?? key

function sessionsHook(presentation?: Record<string, unknown>): PanelTogglesProps['useSessions'] {
  const state = {
    ids: ['s-1'],
    phase: 'ready',
    projectionsBySession: {},
    byId: {
      's-1': {
        id: 's-1',
        displayTitle: 'Session',
        running: false,
        blank: false,
        retainedBy: { mainView: 1 },
        updatedAt: 1,
        ...(presentation === undefined ? {} : { presentation }),
      },
    },
  }
  return sel => sel(state as never)
}

function workspaces(itemCount: number): PanelTogglesProps['useWorkspaces'] {
  const state = {
    items: Array.from({ length: itemCount }, () => ({})),
    archivedSessionIds: [],
    state: 'ready',
    phase: 'ready',
    error: null,
    baselinesReady: true,
    recentWorkspaceId: undefined,
  } as unknown as WorkspaceListState
  return sel => sel(state)
}

function shortcutEntry(
  id: string,
  keys: readonly string[],
  aria: string | undefined,
  options: { binding?: null | Record<string, unknown>; modified?: boolean } = {},
): ShortcutCatalogEntry {
  const binding = options.binding === null
    ? null
    : (options.binding ?? { code: 'KeyT', modifiers: ['meta'] }) as unknown as ShortcutCatalogEntry['binding']
  return {
    id: id as ShortcutCatalogEntry['id'],
    label: id,
    aliases: [],
    keys,
    aria,
    binding,
    modified: options.modified ?? false,
    conflicts: [],
    issue: null,
  }
}

function mount(opts: {
  activePanelId?: string | null
  rightbarShown?: boolean
  surfaces?: number
  terminalDrawer?: number
  workspaceCount?: number
  terminalToggle?: boolean
  surfacesToggle?: boolean
  hideLayoutToggles?: boolean
  presentation?: Record<string, unknown>
  shortcuts?: readonly ShortcutCatalogEntry[]
} = {}) {
  const toggleSurfaces = vi.fn()
  const toggleTerminalDrawer = vi.fn()
  const usePanelInfo = opts.activePanelId === undefined
    ? panelInfoStub
    : ((selector: (s: unknown) => unknown) => selector({ activePanelId: opts.activePanelId })) as never
  render(
    <PanelToggles
      {...allowAllAccess}
      {...responsiveHooks()}
      {...themeHooks()}
      useContextMenu={contextMenuHook()}
      usePanelInfo={usePanelInfo}
      useResource={resourceStub}
      surfaces={opts.surfaces ?? 0}
      rightbarShown={opts.rightbarShown ?? false}
      terminalDrawer={opts.terminalDrawer ?? 0}
      managedSession={false}
      {...(opts.hideLayoutToggles === undefined ? {} : { hideLayoutToggles: opts.hideLayoutToggles })}
      useSessions={sessionsHook(opts.presentation)}
      useSessionStatus={sel => sel(new Map())}
      useSessionRetainInfo={() => undefined}
      useWorkspaces={workspaces(opts.workspaceCount ?? 1)}
      useTerminalToggle={sel => sel(opts.terminalToggle !== false)}
      useSurfacesToggle={sel => sel(opts.surfacesToggle !== false)}
      useShortcuts={sel => sel(opts.shortcuts ?? [])}
      toggleSurfaces={toggleSurfaces}
      toggleTerminalDrawer={toggleTerminalDrawer}
      t={t}
    />,
  )
  return { toggleSurfaces, toggleTerminalDrawer }
}

afterEach(cleanup)

describe('PanelToggles', () => {
  it('calls toggleTerminalDrawer when the terminal icon is clicked', () => {
    const b = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Toggle terminal drawer' }))
    expect(b.toggleTerminalDrawer).toHaveBeenCalledOnce()
    expect(b.toggleSurfaces).not.toHaveBeenCalled()
  })

  it('calls toggleSurfaces when the right-panel icon is clicked', () => {
    const b = mount()
    fireEvent.click(screen.getByRole('button', { name: "Toggle right sidebar" }))
    expect(b.toggleSurfaces).toHaveBeenCalledOnce()
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
  })

  it('marks the right-panel toggle pressed when the shared panel is open', () => {
    mount({ rightbarShown: true })
    expect(screen.getByRole('button', { name: "Toggle right sidebar" }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('marks the terminal toggle pressed when the drawer is open', () => {
    mount({ terminalDrawer: 280 })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('Ctrl+\\ toggles the surfaces column', () => {
    const b = mount()
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(b.toggleSurfaces).toHaveBeenCalledOnce()
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
  })

  it('Ctrl+` toggles the terminal drawer when a workspace exists', () => {
    const b = mount()
    fireEvent.keyDown(window, { key: '`', ctrlKey: true })
    expect(b.toggleTerminalDrawer).toHaveBeenCalledOnce()
    expect(b.toggleSurfaces).not.toHaveBeenCalled()
  })

  it('ignores shortcuts while typing in an input', () => {
    const b = mount()
    const input = document.createElement('input')
    document.body.append(input)
    fireEvent.keyDown(input, { key: '\\', ctrlKey: true })
    fireEvent.keyDown(input, { key: '`', ctrlKey: true })
    expect(b.toggleSurfaces).not.toHaveBeenCalled()
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
    input.remove()
  })

  it('toggles the terminal drawer from the Ghostty pane textarea but not the surfaces column', () => {
    const b = mount()
    const pane = document.createElement('div')
    pane.setAttribute('data-terminal-pane', 'pty-1')
    const input = document.createElement('textarea')
    pane.append(input)
    document.body.append(pane)
    fireEvent.keyDown(input, { key: '`', ctrlKey: true })
    expect(b.toggleTerminalDrawer).toHaveBeenCalledOnce()
    fireEvent.keyDown(input, { key: '\\', ctrlKey: true })
    expect(b.toggleSurfaces).not.toHaveBeenCalled()
    pane.remove()
  })

  it('disables the terminal toggle when no workspace is available', () => {
    const b = mount({ workspaceCount: 0 })
    const terminal = screen.getByRole<HTMLButtonElement>('button', { name: 'Toggle terminal drawer' })
    expect(terminal.disabled).toBe(true)
    fireEvent.click(terminal)
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: "Toggle right sidebar" }).disabled).toBe(false)
    fireEvent.keyDown(window, { key: '`', ctrlKey: true })
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(b.toggleSurfaces).toHaveBeenCalledOnce()
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
  })

  it('keeps shortcuts when both titlebar buttons are hidden', () => {
    const b = mount({ terminalToggle: false, surfacesToggle: false })
    expect(screen.queryByRole('button', { name: 'Toggle terminal drawer' })).toBeNull()
    expect(screen.queryByRole('button', { name: "Toggle right sidebar" })).toBeNull()
    expect(document.querySelector('[data-panel-layout-controls]')).toBeNull()
    fireEvent.keyDown(window, { key: '`', ctrlKey: true })
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(b.toggleTerminalDrawer).toHaveBeenCalledOnce()
    expect(b.toggleSurfaces).toHaveBeenCalledOnce()
  })

  it('omits only the hidden panel button', () => {
    mount({ terminalToggle: false })
    expect(screen.queryByRole('button', { name: 'Toggle terminal drawer' })).toBeNull()
    expect(screen.getByRole('button', { name: "Toggle right sidebar" })).toBeTruthy()
  })

  it('omits the surfaces button while the terminal toggle stays', () => {
    mount({ surfacesToggle: false })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: "Toggle right sidebar" })).toBeNull()
  })

  it('unmounts panel layout toggles and skips DOM shortcuts when hideLayoutToggles is true', () => {
    const b = mount({ hideLayoutToggles: true })
    expect(screen.queryByRole('button', { name: 'Toggle terminal drawer' })).toBeNull()
    expect(screen.queryByRole('button', { name: "Toggle right sidebar" })).toBeNull()
    expect(document.querySelector('[data-panel-layout-controls]')).toBeNull()
    fireEvent.keyDown(window, { key: '`', ctrlKey: true })
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(b.toggleTerminalDrawer).not.toHaveBeenCalled()
    expect(b.toggleSurfaces).not.toHaveBeenCalled()
  })

  it('hides the rightbar button and routes Ctrl+\\ to dsh:toggle-bot-task-deck when presentation.rightbar is none', () => {
    const b = mount({ presentation: { owner: 'bots', title: 'Bot', rightbar: 'none' } })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: "Toggle right sidebar" })).toBeNull()

    const deckToggle = vi.fn()
    window.addEventListener('dsh:toggle-bot-task-deck', deckToggle)
    try {
      fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
      expect(deckToggle).toHaveBeenCalledOnce()
      expect(b.toggleSurfaces).not.toHaveBeenCalled()

      // While a modal dialog is open, Ctrl+\ must remain blocked (matching apply.ts).
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      dialog.setAttribute('aria-modal', 'true')
      document.body.append(dialog)
      try {
        fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
        expect(deckToggle).toHaveBeenCalledOnce()
        expect(b.toggleSurfaces).not.toHaveBeenCalled()
      } finally {
        dialog.remove()
      }
    } finally {
      window.removeEventListener('dsh:toggle-bot-task-deck', deckToggle)
    }
  })

  it('blocks web Ctrl+\\ on ordinary sessions when a modal dialog is open', () => {
    const b = mount()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    try {
      fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
      expect(b.toggleSurfaces).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(b.toggleSurfaces).toHaveBeenCalledOnce()
  })
})


describe('PanelToggles shortcut presentation', () => {
  afterEach(() => {
    delete document.documentElement.dataset.platform
  })

  it('renders the effective macOS catalog binding without hardcoding Ctrl', () => {
    mount({
      shortcuts: [
        shortcutEntry('terminal.drawer.toggle', ['⌘', '`'], 'Meta+`'),
        shortcutEntry('surfaces.toggle', ['⌘', '\\'], 'Meta+\\'),
      ],
    })
    const terminal = screen.getByRole('button', { name: 'Toggle terminal drawer' })
    const surfaces = screen.getByRole('button', { name: 'Toggle right sidebar' })
    expect(terminal.getAttribute('aria-label')).toBe('Toggle terminal drawer')
    expect(surfaces.getAttribute('aria-label')).toBe('Toggle right sidebar')
    expect(terminal.getAttribute('aria-keyshortcuts')).toBe('Meta+`')
    expect(surfaces.getAttribute('aria-keyshortcuts')).toBe('Meta+\\')
  })

  it('renders Windows catalog bindings and custom rebinds verbatim', () => {
    cleanup()
    mount({
      shortcuts: [
        shortcutEntry('terminal.drawer.toggle', ['Ctrl', '+', '`'], 'Control+`'),
        shortcutEntry('surfaces.toggle', ['⌘', '⇧', 'T'], 'Meta+Shift+T'),
      ],
    })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' }).getAttribute('aria-keyshortcuts')).toBe('Control+`')
    expect(screen.getByRole('button', { name: 'Toggle right sidebar' }).getAttribute('aria-keyshortcuts')).toBe('Meta+Shift+T')
  })

  it('hides shortcut hints for an explicitly unbound command', () => {
    mount({
      shortcuts: [
        shortcutEntry('terminal.drawer.toggle', [], undefined, { binding: null, modified: true }),
        shortcutEntry('surfaces.toggle', [], undefined, { binding: null, modified: true }),
      ],
    })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' }).getAttribute('aria-keyshortcuts')).toBeNull()
    expect(screen.getByRole('button', { name: 'Toggle right sidebar' }).getAttribute('aria-keyshortcuts')).toBeNull()
    expect(resolveTitlebarShortcut(shortcutEntry('terminal.drawer.toggle', [], undefined, { binding: null, modified: true }), 'terminal'))
      .toEqual({ keys: undefined, aria: undefined })
  })

  it('falls back to platform chord defaults when the catalog is empty on Web', () => {
    document.documentElement.dataset.platform = 'macos'
    mount({ shortcuts: [] })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' }).getAttribute('aria-keyshortcuts')).toBe('Meta+`')
    expect(screen.getByRole('button', { name: 'Toggle right sidebar' }).getAttribute('aria-keyshortcuts')).toBe('Meta+\\')
    expect(resolveTitlebarShortcut(undefined, 'terminal')).toEqual({ keys: ['⌘', '`'], aria: 'Meta+`' })
    expect(resolveTitlebarShortcut(undefined, 'surfaces')).toEqual({ keys: ['⌘', '\\'], aria: 'Meta+\\' })

    cleanup()
    document.documentElement.dataset.platform = 'windows'
    mount({ shortcuts: [] })
    expect(screen.getByRole('button', { name: 'Toggle terminal drawer' }).getAttribute('aria-keyshortcuts')).toBe('Control+`')
    expect(screen.getByRole('button', { name: 'Toggle right sidebar' }).getAttribute('aria-keyshortcuts')).toBe('Control+\\')
    expect(resolveTitlebarShortcut(undefined, 'terminal')).toEqual({ keys: ['Ctrl', '`'], aria: 'Control+`' })
    expect(resolveTitlebarShortcut(undefined, 'surfaces')).toEqual({ keys: ['Ctrl', '\\'], aria: 'Control+\\' })
  })

  it('uses platform fallback for unmodified catalog rows without a runtime default, but honors explicit unbinding', () => {
    document.documentElement.dataset.platform = 'macos'
    const webRow = shortcutEntry('terminal.drawer.toggle', [], undefined, { binding: null, modified: false })
    expect(resolveTitlebarShortcut(webRow, 'terminal')).toEqual({ keys: ['⌘', '`'], aria: 'Meta+`' })
    const unboundRow = shortcutEntry('terminal.drawer.toggle', [], undefined, { binding: null, modified: true })
    expect(resolveTitlebarShortcut(unboundRow, 'terminal')).toEqual({ keys: undefined, aria: undefined })
  })
})
