// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, contextMenuHook, bindSnapshotSelector, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SurfacesToggleRow, TerminalToggleRow } from '../src/client/PanelToggleRow.tsx'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { PanelToggleRowProps } from '../src/client/PanelToggleRow.tsx'
import { en } from '../src/client/locales.ts'
const panelInfoStub = ((selector: (s: unknown) => unknown) => selector({ activePanelId: null })) as never
const resourceStub = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never


afterEach(cleanup)

const unused = (() => { throw new Error('unused by PanelToggleRow') }) as never

function shortcutEntry(
  id: string,
  keys: readonly string[],
  aria: string | undefined,
  options: { binding?: null | Record<string, unknown>; modified?: boolean } = {},
): ShortcutCatalogEntry {
  return {
    id: id as ShortcutCatalogEntry['id'],
    label: id,
    aliases: [],
    keys,
    aria,
    binding: options.binding === null ? null : (options.binding ?? { code: 'KeyT', modifiers: ['meta'] }) as unknown as ShortcutCatalogEntry['binding'],
    modified: options.modified ?? false,
    conflicts: [],
    issue: null,
  }
}

function props(opts: { visible?: boolean; writable?: boolean; shortcuts?: readonly ShortcutCatalogEntry[] } = {}): {
  setVisible: ReturnType<typeof vi.fn>
  value: PanelToggleRowProps
} {
  const setVisible = vi.fn()
  return {
    setVisible,
    value: {
      ...allowAllAccess,
      ...responsiveHooks(),
      ...themeHooks(),
      useContextMenu: contextMenuHook(),
      usePanelInfo: panelInfoStub,
      useResource: resourceStub,
      useSessions: unused,
      useSessionStatus: unused,
    useSessionRetainInfo: () => undefined,
      useWorkspaces: unused,
      useVisible: bindSnapshotSelector(createSnapshotStore(opts.visible ?? true)),
      useWritable: bindSnapshotSelector(createSnapshotStore(opts.writable ?? true)),
      useShortcuts: selector => selector(opts.shortcuts ?? []),
      setVisible,
      t: key => (en as Record<string, string>)[key] ?? key,
    },
  }
}

describe('PanelToggleRow', () => {
  it('writes the terminal Switch immediately and disables it when the Host is not writable', () => {
    const writable = props()
    render(<TerminalToggleRow {...writable.value} />)
    const toggle = screen.getByRole('switch', { name: 'Terminal drawer button' })
    expect(toggle).toHaveProperty('checked', true)
    fireEvent.click(toggle)
    expect(writable.setVisible).toHaveBeenCalledWith(false)
    cleanup()
    const locked = props({ writable: false })
    render(<TerminalToggleRow {...locked.value} />)
    expect(screen.getByRole('switch', { name: 'Terminal drawer button' })).toHaveProperty('disabled', true)
  })

  it('writes the surfaces Switch', () => {
    const b = props()
    render(<SurfacesToggleRow {...b.value} />)
    fireEvent.click(screen.getByRole('switch', { name: "Right sidebar button" }))
    expect(b.setVisible).toHaveBeenCalledWith(false)
  })
})


describe('PanelToggleRow shortcut copy', () => {
  afterEach(() => {
    delete document.documentElement.dataset.platform
  })

  it('shows the effective custom shortcut in the InfoTip without hardcoding Ctrl', () => {
    const b = props({
      shortcuts: [
        shortcutEntry('terminal.drawer.toggle', ['⌘', '`'], 'Meta+`'),
        shortcutEntry('surfaces.toggle', ['⌘', '⇧', 'T'], 'Meta+Shift+T'),
      ],
    })
    render(<TerminalToggleRow {...b.value} />)
    fireEvent.click(screen.getByRole('button', { name: /Terminal drawer button/i }))
    expect(screen.getByText(/with the shortcut \(⌘\+`\)/)).toBeTruthy()
    expect(screen.queryByText(/Ctrl/)).toBeNull()
  })

  it('omits the shortcut hint in the InfoTip when a command is explicitly unbound', () => {
    const b = props({
      shortcuts: [
        shortcutEntry('terminal.drawer.toggle', [], undefined, { binding: null, modified: true }),
        shortcutEntry('surfaces.toggle', [], undefined, { binding: null, modified: true }),
      ],
    })
    render(<SurfacesToggleRow {...b.value} />)
    fireEvent.click(screen.getByRole('button', { name: /Right sidebar button/i }))
    expect(screen.getByText(/Turning this off only hides the button\.$/)).toBeTruthy()
    expect(screen.queryByText(/with the shortcut/)).toBeNull()
    expect(screen.queryByText(/Ctrl/)).toBeNull()
  })

  it('falls back to the platform chord on Web when the catalog has no row', () => {
    document.documentElement.dataset.platform = 'macos'
    const b = props({ shortcuts: [] })
    render(<SurfacesToggleRow {...b.value} />)
    fireEvent.click(screen.getByRole('button', { name: /Right sidebar button/i }))
    expect(screen.getByText(/with the shortcut \(⌘\+\\\)/)).toBeTruthy()
  })
})
