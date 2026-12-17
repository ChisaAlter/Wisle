// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CodeEditorSurface } from '../src/client/CodeEditorSurface.tsx'
import { FileTree, type FileTreeInlineEdit, type TreeEntry } from '../src/client/FileTree.tsx'
import { FILE_SEARCH_DEBOUNCE_MS, FilesPanel, type FilesPanelProps } from '../src/client/FilesPanel.tsx'
import { en } from '../src/client/locales.ts'

const t: PropsLocale<'files'>['t'] = key => (en as Record<string, string>)[key] ?? key
const SID = 'session-a11y' as SessionId

function sessions(): SessionListState {
  return {
    ids: [SID],
    byId: {
      [SID]: {
        id: SID,
        displayTitle: 'proj',
        running: false,
        blank: false,
        retainedBy: { mainView: 1 },
        updatedAt: 1,
        cwd: '/tmp/proj',
      },
    },
    phase: 'ready',
    projectionsBySession: {},
  }
}

function StatefulEditor({ initialValue }: { initialValue: string }) {
  const [value, setValue] = useState(initialValue)
  return (
    <CodeEditorSurface
      value={value}
      relativePath="src/example.ts"
      wordWrap={false}
      t={t}
      onChange={setValue}
    />
  )
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('CodeEditorSurface Tab escape and persistent find status (WCAG 2.1.2 / 4.1.3)', () => {
  it('toggles Tab focus escape with Ctrl+M and Escape, announces mode, and resets on blur', () => {
    const { container } = render(<StatefulEditor initialValue="const a = 1" />)
    const textarea = screen.getByLabelText('src/example.ts') as HTMLTextAreaElement
    const describedById = textarea.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    const hint = document.getElementById(describedById!)
    expect(hint?.textContent).toBe(en['editor.tabEscapeHint'])

    const tabStatus = container.querySelector('[data-editor-tab-status]') as HTMLElement
    expect(tabStatus).toBeTruthy()
    expect(tabStatus.getAttribute('role')).toBe('status')
    expect(tabStatus.getAttribute('aria-live')).toBe('polite')
    expect(tabStatus.textContent).toBe('')

    textarea.focus()
    textarea.setSelectionRange(0, 0)

    // Default mode: Tab indents code and prevents default.
    const defaultTabNotCanceled = fireEvent.keyDown(textarea, { key: 'Tab' })
    expect(defaultTabNotCanceled).toBe(false)
    expect(textarea.value).toBe('  const a = 1')

    // Ctrl+M switches to Tab-moves-focus mode and announces via persistent status.
    fireEvent.keyDown(textarea, { key: 'm', ctrlKey: true })
    expect(textarea.getAttribute('data-tab-moves-focus')).toBe('true')
    expect(tabStatus.textContent).toBe(en['editor.tabMovesFocusOn'])

    // Tab and Shift+Tab are no longer prevented and do not mutate the buffer.
    const escapeTabNotCanceled = fireEvent.keyDown(textarea, { key: 'Tab' })
    expect(escapeTabNotCanceled).toBe(true)
    const escapeShiftTabNotCanceled = fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true })
    expect(escapeShiftTabNotCanceled).toBe(true)
    expect(textarea.value).toBe('  const a = 1')

    // Ctrl+M again switches back to indent mode.
    fireEvent.keyDown(textarea, { key: 'm', ctrlKey: true })
    expect(textarea.getAttribute('data-tab-moves-focus')).toBe('false')
    expect(tabStatus.textContent).toBe(en['editor.tabMovesFocusOff'])

    // Escape when find bar is closed enables one-shot Tab focus escape; blur resets it.
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(textarea.getAttribute('data-tab-moves-focus')).toBe('true')
    expect(tabStatus.textContent).toBe(en['editor.tabMovesFocusOn'])
    expect(fireEvent.keyDown(textarea, { key: 'Tab' })).toBe(true)

    fireEvent.blur(textarea)
    expect(textarea.getAttribute('data-tab-moves-focus')).toBe('false')
  })

  it('keeps the find match count mounted as a persistent role=status node while find bar is open', () => {
    const { container } = render(<StatefulEditor initialValue={'alpha\nbeta\nalpha'} />)
    const textarea = screen.getByLabelText('src/example.ts') as HTMLTextAreaElement

    fireEvent.keyDown(textarea, { key: 'f', ctrlKey: true })
    const countNode = container.querySelector('[data-file-find-count]') as HTMLElement
    expect(countNode).toBeTruthy()
    expect(countNode.getAttribute('role')).toBe('status')
    expect(countNode.getAttribute('aria-live')).toBe('polite')
    expect(countNode.getAttribute('aria-atomic')).toBe('true')
    expect(countNode.textContent).toBe('')

    const findInput = screen.getByPlaceholderText(en['find.placeholder'])
    fireEvent.change(findInput, { target: { value: 'alpha' } })
    expect(container.querySelector('[data-file-find-count]')).toBe(countNode)
    expect(countNode.textContent).toBe('1/2')

    // Escape closes the find bar instead of enabling tabMovesFocus.
    fireEvent.keyDown(findInput, { key: 'Escape' })
    expect(container.querySelector('[data-file-find-bar]')).toBeNull()
    expect(textarea.getAttribute('data-tab-moves-focus')).toBe('false')
  })
})

describe('FileTree ARIA semantics, roving tabindex, keyboard navigation, and context menu (WCAG 1.3.1 / 2.1.1 / 2.4.3 / 4.1.2)', () => {
  const ROOT_ENTRIES: TreeEntry[] = [
    { name: 'src', kind: 'directory', path: 'src' },
    { name: 'README.md', kind: 'file', path: 'README.md' },
  ]
  const CHILDREN: Record<string, TreeEntry[]> = {
    src: [
      { name: 'a.ts', kind: 'file', path: 'src/a.ts' },
      { name: 'b.ts', kind: 'file', path: 'src/b.ts' },
    ],
  }

  function ControlledTree({
    onOpenFile = vi.fn(),
    onCopyRelative = vi.fn(),
    initialInlineEdit = null,
  }: {
    onOpenFile?: (path: string) => void
    onCopyRelative?: (path: string) => void
    initialInlineEdit?: FileTreeInlineEdit | null
  }) {
    const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
    return (
      <FileTree
        treeLabel="Workspace files"
        entries={ROOT_ENTRIES}
        childrenByPath={CHILDREN}
        expanded={expanded}
        onToggle={(path) => {
          setExpanded((prev) => {
            const next = new Set(prev)
            if (next.has(path)) next.delete(path)
            else next.add(path)
            return next
          })
        }}
        onOpenFile={onOpenFile}
        onCopyRelative={onCopyRelative}
        copyRelativeLabel="Copy relative path"
        inlineEdit={initialInlineEdit}
        inlineNamePlaceholder="Enter name…"
      />
    )
  }

  it('exposes ARIA tree/treeitem hierarchy and supports full WAI-ARIA keyboard navigation', () => {
    const onOpenFile = vi.fn()
    render(<ControlledTree onOpenFile={onOpenFile} />)

    const tree = screen.getByRole('tree', { name: 'Workspace files' })
    expect(tree).toBeTruthy()
    const items = screen.getAllByRole('treeitem')
    expect(items).toHaveLength(2)

    const srcItem = screen.getByRole('treeitem', { name: 'src' })
    const readmeItem = screen.getByRole('treeitem', { name: 'README.md' })
    expect(srcItem.closest('li')?.getAttribute('role')).toBe('none')
    expect(srcItem.getAttribute('aria-level')).toBe('1')
    expect(srcItem.getAttribute('aria-setsize')).toBe('2')
    expect(srcItem.getAttribute('aria-posinset')).toBe('1')
    expect(srcItem.getAttribute('aria-expanded')).toBe('false')
    expect(srcItem.getAttribute('tabindex')).toBe('0')
    expect(srcItem.getAttribute('aria-selected')).toBe('true')

    expect(readmeItem.getAttribute('aria-level')).toBe('1')
    expect(readmeItem.getAttribute('aria-setsize')).toBe('2')
    expect(readmeItem.getAttribute('aria-posinset')).toBe('2')
    expect(readmeItem.getAttribute('tabindex')).toBe('-1')
    expect(readmeItem.getAttribute('aria-selected')).toBe('false')

    // ArrowRight expands collapsed directory; second ArrowRight moves to first child.
    srcItem.focus()
    fireEvent.keyDown(srcItem, { key: 'ArrowRight' })
    expect(srcItem.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(srcItem, { key: 'ArrowRight' })

    const childA = screen.getByRole('treeitem', { name: 'a.ts' })
    const childB = screen.getByRole('treeitem', { name: 'b.ts' })
    expect(document.activeElement).toBe(childA)
    expect(childA.getAttribute('aria-level')).toBe('2')
    expect(childA.getAttribute('aria-setsize')).toBe('2')
    expect(childA.getAttribute('aria-posinset')).toBe('1')
    expect(childA.getAttribute('tabindex')).toBe('0')
    expect(childB.getAttribute('aria-posinset')).toBe('2')

    // ArrowDown -> childB; Enter opens file.
    fireEvent.keyDown(childA, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(childB)
    fireEvent.keyDown(childB, { key: 'Enter' })
    expect(onOpenFile).toHaveBeenCalledWith('src/b.ts')

    // ArrowLeft from child jumps back to parent directory; second ArrowLeft collapses it.
    fireEvent.keyDown(childB, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(srcItem)
    fireEvent.keyDown(srcItem, { key: 'ArrowLeft' })
    expect(srcItem.getAttribute('aria-expanded')).toBe('false')

    // End / Home jump to last / first row; Space opens file.
    fireEvent.keyDown(srcItem, { key: 'End' })
    expect(document.activeElement).toBe(readmeItem)
    fireEvent.keyDown(readmeItem, { key: ' ' })
    expect(onOpenFile).toHaveBeenCalledWith('README.md')
    fireEvent.keyDown(readmeItem, { key: 'Home' })
    expect(document.activeElement).toBe(srcItem)
  })

  it('opens the shared Menu on Shift+F10 and ContextMenu and restores focus on close', () => {
    const onCopyRelative = vi.fn()
    render(<ControlledTree onCopyRelative={onCopyRelative} />)

    const readmeItem = screen.getByRole('treeitem', { name: 'README.md' })
    readmeItem.focus()
    fireEvent.keyDown(readmeItem, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy()

    // Escape closes menu and returns focus to the treeitem.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(readmeItem)

    // ContextMenu key also opens the menu.
    fireEvent.keyDown(readmeItem, { key: 'ContextMenu' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }))
    expect(onCopyRelative).toHaveBeenCalledWith('README.md')
  })

  it('parks focus on tree sentinel when virtual scroll unmounts the focused row and restores focus on ArrowDown', () => {
    const entries: TreeEntry[] = Array.from({ length: 120 }, (_, index) => ({
      name: `file-${String(index).padStart(3, '0')}.ts`,
      kind: 'file',
      path: `file-${String(index).padStart(3, '0')}.ts`,
    }))

    const { container } = render(
      <FileTree
        treeLabel="Large workspace"
        entries={entries}
        childrenByPath={{}}
        expanded={new Set()}
        onToggle={() => {}}
        onOpenFile={() => {}}
      />,
    )
    const scrollHost = container.firstElementChild as HTMLDivElement
    Object.defineProperty(scrollHost, 'clientHeight', { configurable: true, value: 280 })
    Object.defineProperty(scrollHost, 'clientWidth', { configurable: true, value: 320 })
    vi.spyOn(scrollHost, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 280))
    scrollHost.scrollTo = ((options?: ScrollToOptions | number, y?: number) => {
      const top = typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0)
      scrollHost.scrollTop = top
      fireEvent.scroll(scrollHost)
    }) as typeof scrollHost.scrollTo

    const firstItem = screen.getByRole('treeitem', { name: 'file-000.ts' })
    firstItem.focus()
    expect(document.activeElement).toBe(firstItem)

    // Scroll far down so file-000.ts unmounts from the virtualized window.
    act(() => {
      scrollHost.scrollTop = 2500
      fireEvent.scroll(scrollHost)
    })

    expect(screen.queryByRole('treeitem', { name: 'file-000.ts' })).toBeNull()
    const sentinel = container.querySelector('[data-file-tree-sentinel]') as HTMLElement
    expect(sentinel).toBeTruthy()
    expect(sentinel.getAttribute('tabindex')).toBe('0')
    expect(document.activeElement).toBe(sentinel)
    expect(document.activeElement).not.toBe(document.body)

    // Pressing ArrowDown from the sentinel scrolls back and focuses file-001.ts.
    act(() => {
      fireEvent.keyDown(sentinel, { key: 'ArrowDown' })
      fireEvent.scroll(scrollHost)
    })
    const secondItem = screen.getByRole('treeitem', { name: 'file-001.ts' })
    expect(document.activeElement).toBe(secondItem)
  })

  it('does not steal focus from InlineNameRow during inline rename', () => {
    render(
      <ControlledTree
        initialInlineEdit={{
          kind: 'rename',
          parentPath: '',
          targetPath: 'README.md',
          initialValue: 'README.md',
        }}
      />,
    )
    const input = screen.getByPlaceholderText('Enter name…') as HTMLInputElement
    expect(document.activeElement).toBe(input)
  })
})

describe('FilesPanel persistent search status announcements (WCAG 4.1.3)', () => {
  it('updates a persistently mounted role=status region for content search summary, truncation, and empty state', async () => {
    const searchContent = vi.fn<NonNullable<FilesPanelProps['searchContent']>>()
      .mockResolvedValueOnce({
        ok: true,
        results: [{
          path: 'src/app.ts',
          matches: [{ line: 1, column: 1, preview: 'needle', length: 6 }],
        }],
        totalMatches: 1,
        truncated: true,
      })
      .mockResolvedValueOnce({
        ok: true,
        results: [],
        totalMatches: 0,
        truncated: false,
      })

    const { container } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessions())}
        openFile={() => {}}
        listDir={async () => ({ ok: true, entries: [{ name: 'README.md', kind: 'file' }] })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        searchContent={searchContent}
        t={t}
      />,
    )
    await screen.findByText('README.md')
    fireEvent.click(screen.getByRole('button', { name: en['mode.search'] }))

    const statusRegion = container.querySelector('[data-files-search-status]') as HTMLElement
    expect(statusRegion).toBeTruthy()
    expect(statusRegion.getAttribute('role')).toBe('status')
    expect(statusRegion.getAttribute('aria-live')).toBe('polite')
    expect(statusRegion.textContent).toBe('')

    const searchInput = screen.getByPlaceholderText(en['search.contentPlaceholder'])
    fireEvent.change(searchInput, { target: { value: 'needle' } })
    await waitFor(() => {
      expect(statusRegion.textContent).toContain('1 results in 1 files')
      expect(statusRegion.textContent).toContain(en['search.truncated'])
    })
    expect(container.querySelector('[data-files-search-status]')).toBe(statusRegion)

    fireEvent.change(searchInput, { target: { value: 'missing' } })
    await waitFor(() => {
      expect(statusRegion.textContent).toBe(en['search.noResults'])
    })
    expect(container.querySelector('[data-files-search-status]')).toBe(statusRegion)
  })

  it('updates a persistently mounted role=status region for file search truncation and empty state', async () => {
    const searchFiles = vi.fn<NonNullable<FilesPanelProps['searchFiles']>>()
      .mockResolvedValueOnce({ ok: true, files: ['src/app.ts'], truncated: true })
      .mockResolvedValueOnce({ ok: true, files: [], truncated: false })

    const { container } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessions())}
        openFile={() => {}}
        listDir={async () => ({ ok: true, entries: [{ name: 'README.md', kind: 'file' }] })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        searchFiles={searchFiles}
        t={t}
      />,
    )
    await screen.findByText('README.md')

    const statusRegion = container.querySelector('[data-files-search-status]') as HTMLElement
    expect(statusRegion).toBeTruthy()
    expect(statusRegion.getAttribute('role')).toBe('status')
    expect(statusRegion.getAttribute('aria-live')).toBe('polite')
    expect(statusRegion.textContent).toBe('')

    vi.useFakeTimers()
    const input = screen.getByPlaceholderText(en['search'])
    fireEvent.change(input, { target: { value: 'app' } })
    expect(statusRegion.textContent).toBe(en['search.pending'])

    await act(async () => {
      vi.advanceTimersByTime(FILE_SEARCH_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(statusRegion.textContent).toBe(en['search.truncated'])
    expect(container.querySelector('[data-files-search-status]')).toBe(statusRegion)

    fireEvent.change(input, { target: { value: 'zzz' } })
    await act(async () => {
      vi.advanceTimersByTime(FILE_SEARCH_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(statusRegion.textContent).toBe(en['search.empty'])
    expect(container.querySelector('[data-files-search-status]')).toBe(statusRegion)
  })
})

describe('ui-files focus-visible and 24px target size CSS contracts (WCAG 2.4.7 / 2.5.8)', () => {
  const clientDir = resolve(import.meta.dirname, '../src/client')

  it('keeps visible focus rings on .textarea and .inlineInput without unconditional outline: none', () => {
    const editorCss = readFileSync(resolve(clientDir, 'CodeEditorSurface.module.css'), 'utf8')
    const treeCss = readFileSync(resolve(clientDir, 'FileTree.module.css'), 'utf8')

    expect(editorCss).not.toMatch(/\.textarea:focus\s*\{\s*outline:\s*none;?\s*\}/)
    expect(editorCss).toContain('.textarea:focus-visible')
    expect(editorCss).toContain('--dsw-focus-ring-color')
    expect(editorCss).toContain('--dsw-alias-state-business-primary')

    expect(treeCss).toContain('.inlineInput:focus-visible')
    expect(treeCss).toContain('.row:focus-visible')
    expect(treeCss).toContain('--dsw-focus-ring-color')
    expect(treeCss).toContain('--dsw-alias-state-business-primary')
  })

  it('enforces >= 24x24px minimum target sizes on .mention, .modeButton, and .flagButton', () => {
    const treeCss = readFileSync(resolve(clientDir, 'FileTree.module.css'), 'utf8')
    const panelCss = readFileSync(resolve(clientDir, 'FilesPanel.module.css'), 'utf8')

    expect(treeCss).toMatch(/\.mention\s*\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;/s)
    expect(panelCss).toMatch(/\.modeButton\s*\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;/s)
    expect(panelCss).toMatch(/\.flagButton\s*\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;/s)
    expect(panelCss).toContain('.modeButton:focus-visible')
    expect(panelCss).toContain('.flagButton:focus-visible')
    expect(panelCss).toContain('--dsw-focus-ring-color')
  })
})
