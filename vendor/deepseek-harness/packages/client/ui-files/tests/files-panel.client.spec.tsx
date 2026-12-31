// @vitest-environment jsdom
import { Profiler } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, act, within } from '@testing-library/react'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-client-ui-primitives/client')>()
  return { ...actual, writeClipboard: vi.fn(async () => true) }
})
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { filterEntries } from '../src/client/filter.ts'
import { FileTree, joinRel } from '../src/client/FileTree.tsx'
import { FilePreview, type FilePreviewProps } from '../src/client/FilePreview.tsx'
import { resolveCenteredFileLineScrollTop } from '../src/client/fileLineReveal.ts'
import type { FilesPanelProps } from '../src/client/FilesPanel.tsx'
import { FILE_SEARCH_DEBOUNCE_MS, FilesPanel } from '../src/client/FilesPanel.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { DirEntry, ListDirResult, SearchFilesOptions, SearchFilesResult } from '../src/client/shell.ts'


const t: FilesPanelProps['t'] = key => (en as Record<string, string>)[key] ?? key
const SID = 'session-files' as SessionId
const BACKGROUND_SID = 'session-files-background' as SessionId

function sessionList(cwd: string | undefined, mainView = true): SessionListState {
  const byId = {
    ...(cwd === undefined
      ? {}
      : {
      [SID]: {
        id: SID,
        displayTitle: 'proj',
        running: false,
        blank: false,
        retainedBy: mainView ? { mainView: 1 } : {},
        updatedAt: 1,
        ...(cwd ? { cwd } : {}),
      },
      }),
    [BACKGROUND_SID]: {
      id: BACKGROUND_SID,
      displayTitle: 'background',
      running: false,
      blank: false,
      retainedBy: {},
      updatedAt: 1,
      cwd: '/tmp/background',
    },
  }
  return {
    ids: Object.keys(byId) as SessionId[],
    byId,
    phase: 'ready',
    projectionsBySession: {},
  }
}

const FAKE_ROOT: DirEntry[] = [
  { name: 'src', kind: 'directory' },
  { name: 'README.md', kind: 'file' },
]

const FAKE_SRC: DirEntry[] = [
  { name: 'index.ts', kind: 'file' },
]

function listDirFake(cwd: string, relativePath: string): Promise<ListDirResult> {
  if (cwd !== '/tmp/proj') return Promise.resolve({ ok: false, message: 'missing' })
  if (relativePath === '' || relativePath === '.') {
    return Promise.resolve({ ok: true, entries: FAKE_ROOT })
  }
  if (relativePath === 'src') return Promise.resolve({ ok: true, entries: FAKE_SRC })
  return Promise.resolve({ ok: true, entries: [] })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  delete (window as Window & { shell?: unknown }).shell
})

describe('filterEntries', () => {
  it('keeps ancestor directories of a name match', () => {
    const src = { name: 'src', kind: 'directory' as const, path: 'src' }
    const readme = { name: 'README.md', kind: 'file' as const, path: 'README.md' }
    const index = { name: 'index.ts', kind: 'file' as const, path: 'src/index.ts' }
    expect(filterEntries([src, readme], 'index', { src: [index] }).map(entry => entry.path)).toEqual(['src'])
    expect(filterEntries([src, readme], '', { src: [index] })).toHaveLength(2)
  })
})

describe('FileTree', () => {
  it('shows file type artwork in the tree and while entering a new filename', () => {
    const entries = FAKE_ROOT.map(entry => ({ ...entry, path: entry.name }))
    render(
      <FileTree
        entries={entries}
        childrenByPath={{}}
        expanded={new Set()}
        onToggle={vi.fn()}
        onOpenFile={vi.fn()}
        inlineEdit={{ kind: 'create-file', parentPath: '', initialValue: '' }}
      />,
    )
    const readme = screen.getByRole('treeitem', { name: 'README.md' })
    expect(readme.querySelector('[data-file-type-mark]')).not.toBeNull()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'summary.csv' } })
    expect(input.parentElement?.querySelector('[data-file-type-mark]')).not.toBeNull()
    fireEvent.change(input, { target: { value: 'summary.unknown' } })
    expect(input.parentElement?.querySelector('[data-file-type-mark]')).toBeNull()
  })

  it('renders a fake directory and opens a file on click', () => {
    const onOpenFile = vi.fn()
    const onMention = vi.fn()
    const onCopyRelative = vi.fn()
    const onCopyAbsolute = vi.fn()
    const entries = FAKE_ROOT.map(entry => ({ ...entry, path: joinRel('', entry.name) }))
    render(
      <FileTree
        entries={entries}
        childrenByPath={{}}
        expanded={new Set()}
        onToggle={() => {}}
        onOpenFile={onOpenFile}
        onMention={onMention}
        onCopyRelative={onCopyRelative}
        onCopyAbsolute={onCopyAbsolute}
        mentionLabel="Mention in composer"
        copyRelativeLabel="Copy relative path"
        copyAbsoluteLabel="Copy absolute path"
      />,
    )
    expect(screen.getByText('src')).toBeTruthy()
    fireEvent.click(screen.getByRole('treeitem', { name: /README.md/ }))
    expect(onOpenFile).toHaveBeenCalledWith('README.md')
    fireEvent.click(screen.getByRole('button', { name: 'Mention in composer' }))
    expect(onMention).toHaveBeenCalledWith('README.md')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }))
    expect(onCopyRelative).toHaveBeenCalledWith('README.md')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy absolute path' }))
    expect(onCopyAbsolute).toHaveBeenCalledWith('README.md')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.keyDown(document, { key: 'Escape' })
  })

  it('includes Show in folder on files and directories', () => {
    const onShowInFolder = vi.fn()
    const onOpenInEditor = vi.fn()
    const onOpenWithSystemDefault = vi.fn()
    const entries = FAKE_ROOT.map(entry => ({ ...entry, path: joinRel('', entry.name) }))
    render(
      <FileTree
        entries={entries}
        childrenByPath={{}}
        expanded={new Set()}
        onToggle={() => {}}
        onOpenFile={() => {}}
        onShowInFolder={onShowInFolder}
        onOpenInEditor={onOpenInEditor}
        onOpenWithSystemDefault={onOpenWithSystemDefault}
        editors={[{ id: 'vscode', label: 'VS Code' }]}
        showInFolderLabel="在文件夹中显示"
        openWithSystemDefaultLabel="系统默认程序"
      />,
    )
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: '在文件夹中显示' }))
    expect(onShowInFolder).toHaveBeenCalledWith('README.md')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'VS Code' }))
    expect(onOpenInEditor).toHaveBeenCalledWith('vscode', 'README.md')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: '系统默认程序' }))
    expect(onOpenWithSystemDefault).toHaveBeenCalledWith('README.md')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /src/ }))
    expect(screen.getByRole('menuitem', { name: '在文件夹中显示' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'VS Code' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '系统默认程序' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: '在文件夹中显示' }))
    expect(onShowInFolder).toHaveBeenCalledWith('src')
  })

  it('tags file rows for mention drag and ignores click while dragging', () => {
    const onOpenFile = vi.fn()
    const entries = FAKE_ROOT.map(entry => ({ ...entry, path: joinRel('', entry.name) }))
    render(
      <FileTree
        entries={entries}
        childrenByPath={{}}
        expanded={new Set()}
        onToggle={() => {}}
        onOpenFile={onOpenFile}
      />,
    )
    const fileRow = screen.getByRole('treeitem', { name: /README.md/ })
    const dirRow = screen.getByRole('treeitem', { name: /src/ })
    expect(fileRow.getAttribute('draggable')).toBe('true')
    expect(fileRow.getAttribute('data-item-path')).toBe('README.md')
    expect(dirRow.getAttribute('draggable')).not.toBe('true')
    const dataTransfer = {
      setData: vi.fn(),
      getData: vi.fn(() => ''),
    }
    fireEvent.dragStart(fileRow, { dataTransfer })
    fireEvent.click(fileRow)
    expect(onOpenFile).not.toHaveBeenCalled()
    fireEvent.dragEnd(fileRow)
    fireEvent.click(fileRow)
    expect(onOpenFile).toHaveBeenCalledWith('README.md')
  })

  it('skips the context menu when copy actions are absent', () => {
    const entries = FAKE_ROOT.map(entry => ({ ...entry, path: joinRel('', entry.name) }))
    render(
      <FileTree
        entries={entries}
        childrenByPath={{}}
        expanded={new Set()}
        onToggle={() => {}}
        onOpenFile={() => {}}
      />,
    )
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('FilesPanel', () => {
  it('bounds complete search requests and retains directory order despite out-of-order replies', async () => {
    const dirs = Array.from({ length: 8 }, (_, index) => ({ name: `d${index}`, kind: 'directory' as const }))
    const pending = new Map<string, (result: ListDirResult) => void>()
    let active = 0
    let peak = 0
    const listDir = vi.fn<FilesPanelProps['listDir']>(async (_cwd, path) => {
      if (path === '') return { ok: true, entries: dirs }
      active += 1
      peak = Math.max(peak, active)
      try {
        return await new Promise<ListDirResult>(resolve => { pending.set(path, resolve) })
      } finally { active -= 1 }
    })
    render(<FilesPanel
      sessionId={SID} useSessions={sel => sel(sessionList('/tmp/proj'))} openFile={() => {}}
      listDir={listDir} readFile={async () => ({ ok: false })} readFileMedia={async () => ({ ok: false })}
      mentionFile={() => {}} writeFile={async () => ({ ok: true })} t={t}
    />)
    await screen.findByRole('treeitem', { name: /d0/ })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'leaf' } })
    await waitFor(() => { expect(pending.size).toBe(4) })
    expect(screen.getByRole('status').textContent).toBe('Searching…')
    for (const batch of [[3, 1, 2, 0], [7, 5, 6, 4]]) {
      await act(async () => {
        for (const index of batch) {
          const path = `d${index}`
          pending.get(path)!({ ok: true, entries: [{ name: `leaf${index}.ts`, kind: 'file' }] })
          pending.delete(path)
        }
      })
      if (batch[0] === 3) await waitFor(() => { expect(pending.size).toBe(4) })
    }
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('') })
    const rows = screen.getAllByRole('button').filter(button => button.textContent?.includes('leaf'))
    expect(rows.map(row => row.textContent)).toEqual(dirs.map((_, index) => `leaf${index}.tsd${index}/leaf${index}.ts`))
    expect(peak).toBe(4)
    const calls = listDir.mock.calls.length
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'leaf7' } })
    expect(screen.getByText('leaf7.ts')).toBeTruthy()
    expect(listDir.mock.calls.length).toBe(calls)
  })

  it('does not schedule descendants after a search is cleared while its batch is in flight', async () => {
    const dirs = Array.from({ length: 8 }, (_, index) => ({ name: `d${index}`, kind: 'directory' as const }))
    const pending: ((result: ListDirResult) => void)[] = []
    const listDir = vi.fn<FilesPanelProps['listDir']>(async (_cwd, path) => {
      if (path === '') return { ok: true, entries: dirs }
      return new Promise<ListDirResult>(resolve => { pending.push(resolve) })
    })
    render(<FilesPanel
      sessionId={SID} useSessions={sel => sel(sessionList('/tmp/proj'))} openFile={() => {}}
      listDir={listDir} readFile={async () => ({ ok: false })} readFileMedia={async () => ({ ok: false })}
      mentionFile={() => {}} writeFile={async () => ({ ok: true })} t={t}
    />)
    await screen.findByRole('treeitem', { name: /d0/ })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'leaf' } })
    await waitFor(() => { expect(pending.length).toBe(4) })
    const calls = listDir.mock.calls.length
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: '' } })
    await act(async () => {
      for (const finish of pending) finish({ ok: true, entries: [{ name: 'deeper', kind: 'directory' }] })
    })
    expect(listDir.mock.calls.length).toBe(calls)
    expect(screen.getByRole('status').textContent).toBe('')
    expect(screen.getByRole('treeitem', { name: /d0/ })).toBeTruthy()
  })

  it('keeps a late expansion from an earlier workspace out of the current tree', async () => {
    let cwd = '/tmp/old'
    let finishOld!: (result: ListDirResult) => void
    const listDir: FilesPanelProps['listDir'] = async (target, path) => {
      if (path === '') return { ok: true, entries: [{ name: 'src', kind: 'directory' }] }
      if (target === '/tmp/old') return new Promise(resolve => { finishOld = resolve })
      return { ok: true, entries: [{ name: 'current.ts', kind: 'file' }] }
    }
    const props: FilesPanelProps = {
      sessionId: SID, useSessions: selector => selector(sessionList(cwd)), openFile: () => {}, listDir,
      readFile: async () => ({ ok: false }), readFileMedia: async () => ({ ok: false }),
      mentionFile: () => {}, writeFile: async () => ({ ok: true }), t,
    }
    const view = render(<FilesPanel {...props} />)
    fireEvent.click(await screen.findByRole('treeitem', { name: /src/ }))
    cwd = '/tmp/current'
    view.rerender(<FilesPanel {...props} />)
    await act(async () => { await Promise.resolve() })
    fireEvent.click(await screen.findByRole('treeitem', { name: /src/ }))
    await screen.findByText('current.ts')
    await act(async () => {
      finishOld({ ok: true, entries: [{ name: 'stale.ts', kind: 'file' }] })
    })
    expect(screen.queryByText('stale.ts')).toBeNull()
    expect(screen.getByText('current.ts')).toBeTruthy()
  })

  it('ignores a background workspace after the main-view session is released', () => {
    render(
      <FilesPanel
        sessionId={undefined}
        useSessions={sel => sel(sessionList('/tmp/main', false))}
        openFile={() => {}}
        listDir={async () => ({ ok: true, entries: FAKE_ROOT })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(screen.getByText('A workspace is required to browse files.')).toBeTruthy()
  })

  it('lists a fake workspace and calls openFile for a file click', async () => {
    const openFile = vi.fn()
    const listDir = vi.fn(listDirFake)
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={openFile}
        listDir={listDir}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    expect(listDir).toHaveBeenCalledWith('/tmp/proj', '')
    fireEvent.click(screen.getByRole('treeitem', { name: /README.md/ }))
    expect(openFile).toHaveBeenCalledWith('README.md')
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    await waitFor(() => {
      expect(listDir).toHaveBeenCalledWith('/tmp/proj', 'src')
    })
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('treeitem', { name: /index.ts/ }))
    expect(openFile).toHaveBeenCalledWith('src/index.ts')
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    expect(screen.getByText('index.ts')).toBeTruthy()
  })

  it('shows the list error when listDir rejects', async () => {
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async () => { throw new Error('unknown id') }}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not list the directory.')).toBeTruthy()
  })

  it('mentions a file and refreshes the tree', async () => {
    const mentionFile = vi.fn()
    const listDir = vi.fn(listDirFake)
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={listDir}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={mentionFile}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add reference' }))
    expect(mentionFile).toHaveBeenCalledWith(SID, 'README.md')
    expect(screen.queryByRole('heading')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(listDir.mock.calls.length).toBeGreaterThan(1)
    })
  })

  it('copies relative and absolute paths from the context menu', async () => {
    vi.mocked(writeClipboard).mockClear()
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }))
    await waitFor(() => {
      expect(writeClipboard).toHaveBeenCalledWith('README.md')
    })
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy absolute path' }))
    await waitFor(() => {
      expect(writeClipboard).toHaveBeenCalledWith('/tmp/proj/README.md')
    })
    vi.useFakeTimers()
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }))
    await act(async () => {
      await Promise.resolve()
    })
    // Copy feedback is its own status marker; the Refresh control is untouched.
    expect(screen.getAllByRole('status').some(el => el.textContent === 'Copied')).toBe(true)
    expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(1199)
    })
    expect(screen.getAllByRole('status').some(el => el.textContent === 'Copied')).toBe(true)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(screen.getAllByRole('status').some(el => el.textContent === 'Copied')).toBe(false)
    vi.useRealTimers()
  })

  it('copies a markdown mention from the context menu', async () => {
    vi.mocked(writeClipboard).mockClear()
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy mention' }))
    await waitFor(() => {
      expect(writeClipboard).toHaveBeenCalledWith('[README.md](README.md)')
    })
  })

  it('shows the empty-cwd message when no workspace is attached', () => {
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList(undefined))}
        openFile={() => {}}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(screen.getByText('A workspace is required to browse files.')).toBeTruthy()
  })

  it('does not paint empty-directory while the root listing is in flight', async () => {
    let finish!: (value: ListDirResult) => void
    const pending = new Promise<ListDirResult>((resolve) => { finish = resolve })
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={() => pending}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    const refresh = screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement
    expect(refresh.getAttribute('aria-busy')).toBe('true')
    expect(refresh.disabled).toBe(true)
    expect(screen.queryByText('This directory is empty.')).toBeNull()
    await act(async () => {
      finish({ ok: true, entries: FAKE_ROOT })
    })
    expect(await screen.findByText('README.md')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBe(refresh)
    expect(refresh.getAttribute('aria-busy')).toBeNull()
    expect(refresh.disabled).toBe(false)
  })

  it('shows the empty-directory message when listing returns no entries', async () => {
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async () => ({ ok: true, entries: [] })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('This directory is empty.')).toBeTruthy()
    cleanup()
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async () => ({ ok: true })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('This directory is empty.')).toBeTruthy()
  })

  it('shows the list message when listDir returns not-ok', async () => {
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async () => ({ ok: false, message: 'denied' })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('denied')).toBeTruthy()
  })

  it('does not mention without a session and reports a child-list error', async () => {
    vi.mocked(writeClipboard).mockResolvedValueOnce(false)
    const mentionFile = vi.fn()
    render(
      <FilesPanel
        sessionId={undefined}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async (_cwd, relativePath) => {
          if (relativePath === 'src') return { ok: false }
          return listDirFake('/tmp/proj', relativePath)
        }}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={mentionFile}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: 'Mention in composer' })).toBeNull()
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /README.md/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }))
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    expect(await screen.findByText('Could not list the directory.')).toBeTruthy()
  })

  it('surfaces a thrown child listing error', async () => {
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async (_cwd, relativePath) => {
          if (relativePath === 'src') throw new Error('boom')
          return listDirFake('/tmp/proj', relativePath)
        }}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    expect(await screen.findByText('Could not list the directory.')).toBeTruthy()
  })

  it('ignores a late listDir, uses fallback copy, and expands empty children', async () => {
    let finish!: (value: ListDirResult) => void
    const pending = new Promise<ListDirResult>((resolve) => { finish = resolve })
    const { unmount } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={() => pending}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    unmount()
    finish({ ok: true, entries: FAKE_ROOT })
    let fail!: (error: Error) => void
    const rejecting = new Promise<ListDirResult>((_, reject) => { fail = reject })
    const { unmount: unmountReject } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={() => rejecting}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    unmountReject()
    fail(new Error('late'))
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async (_cwd, relativePath) => {
          if (relativePath === 'src') return { ok: true }
          if (relativePath === '') return { ok: false }
          return { ok: false }
        }}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not list the directory.')).toBeTruthy()
    cleanup()
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={async (_cwd, relativePath) => {
          if (relativePath === '') return { ok: true, entries: FAKE_ROOT }
          return { ok: true }
        }}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('src')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    expect(screen.getByText('src')).toBeTruthy()
  })

  it('filters the tree from the search field and clears on Escape', async () => {
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'README' } })
    })
    await waitFor(() => {
      expect(screen.queryByText('src')).toBeNull()
    })
    expect(screen.getByRole('button', { name: /README.md/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /index.ts/ })).toBeNull()
    fireEvent.keyDown(screen.getByLabelText('Search files'), { key: 'Escape' })
    await waitFor(() => {
      expect(screen.getByText('src')).toBeTruthy()
    })
  })

  it('re-walks an active search on refresh instead of dropping nested matches', async () => {
    const listDir = vi.fn(listDirFake)
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={listDir}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'index' } })
    expect(await screen.findByText('index.ts')).toBeTruthy()
    const callsBefore = listDir.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(listDir.mock.calls.length).toBeGreaterThan(callsBefore)
    })
    expect(screen.getByText('index.ts')).toBeTruthy()
  })

  it('walks once per search session and filters further keystrokes in memory', async () => {
    const listDir = vi.fn(listDirFake)
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={() => {}}
        listDir={listDir}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'i' } })
    expect(await screen.findByText('src/index.ts')).toBeTruthy()
    const callsAfterWalk = listDir.mock.calls.length
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'in' } })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'index' } })
    expect(await screen.findByText('src/index.ts')).toBeTruthy()
    // Keystrokes inside one search session must not re-walk the tree.
    expect(listDir.mock.calls.length).toBe(callsAfterWalk)
    // Clearing and retyping starts a new session and re-walks once.
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'read' } })
    await waitFor(() => {
      expect(listDir.mock.calls.length).toBeGreaterThan(callsAfterWalk)
    })
  })

  it('walks nested directories with no depth cap during search', async () => {
    const deepList: FilesPanelProps['listDir'] = async (_cwd, relativePath) => {
      const depth = relativePath === '' ? 0 : relativePath.split('/').length
      if (depth >= 10) return { ok: true, entries: [{ name: 'leaf.ts', kind: 'file' }] }
      return { ok: true, entries: [{ name: `d${depth}`, kind: 'directory' }] }
    }
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/deep'))}
        openFile={() => {}}
        listDir={deepList}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('d0')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'leaf' } })
    expect(await screen.findByText('leaf.ts')).toBeTruthy()
    expect(screen.queryByText('Search stopped early (depth or directory limit).')).toBeNull()
  })

  it('shows picker rows for index that call openFile', async () => {
    const openFile = vi.fn()
    const listDir: FilesPanelProps['listDir'] = async (_cwd, relativePath) => {
      if (relativePath === '') return { ok: true, entries: [{ name: 'apps', kind: 'directory' }] }
      if (relativePath === 'apps') return { ok: true, entries: [{ name: 'web', kind: 'directory' }] }
      if (relativePath === 'apps/web') return { ok: true, entries: [{ name: 'src', kind: 'directory' }] }
      if (relativePath === 'apps/web/src') {
        return { ok: true, entries: [{ name: 'index.ts', kind: 'file' }] }
      }
      return { ok: true, entries: [] }
    }
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={openFile}
        listDir={listDir}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('apps')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'index' } })
    expect(await screen.findByText('apps/web/src/index.ts')).toBeTruthy()
    const search = screen.getByLabelText('Search files')
    const row = screen.getByRole('button', { name: /apps\/web\/src\/index\.ts/ })
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(openFile).not.toHaveBeenCalled()
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(row)
    fireEvent.keyDown(row, { key: 'Escape' })
    expect(document.activeElement).toBe(search)
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(openFile).toHaveBeenCalledTimes(1)
    expect(openFile).toHaveBeenCalledWith('apps/web/src/index.ts')
    fireEvent.click(row)
    expect(openFile).toHaveBeenCalledTimes(2)
  })

  it('switches to Search mode, toggles flags, renders grouped results, and opens file at line', async () => {
    const openFile = vi.fn()
    const cancelSearch = vi.fn(async () => ({ ok: true }))
    const searchContent = vi.fn(async (_cwd: string, _opts: { query: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; searchId?: string }) => ({
      ok: true,
      results: [
        {
          path: 'src/app.ts',
          matches: [
            { line: 12, column: 7, length: 5, preview: 'const token = 1' },
            { line: 28, column: 8, length: 5, preview: 'return token' },
          ],
        },
      ],
      totalMatches: 2,
      truncated: false,
    }))
    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={openFile}
        listDir={async () => ({ ok: true, entries: [{ name: 'src', kind: 'directory' }] })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        searchContent={searchContent}
        cancelSearch={cancelSearch}
        t={t}
      />,
    )
    await screen.findByText('src')
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const contentInput = screen.getByLabelText('Search in files…')
    fireEvent.change(contentInput, { target: { value: 'token' } })
    await waitFor(() => {
      expect(searchContent).toHaveBeenCalledWith(
        '/tmp/proj',
        expect.objectContaining({ query: 'token', caseSensitive: false, wholeWord: false, regex: false }),
      )
    })
    expect(await screen.findByText('src/app.ts')).toBeTruthy()
    expect(screen.getByText('2 results in 1 files')).toBeTruthy()

    // Toggle Match case flag and verify search re-runs with caseSensitive: true.
    fireEvent.click(screen.getByRole('button', { name: 'Match case' }))
    await waitFor(() => {
      expect(searchContent).toHaveBeenLastCalledWith(
        '/tmp/proj',
        expect.objectContaining({ query: 'token', caseSensitive: true }),
      )
    })

    // Click a matched line to jump to line 12.
    fireEvent.click(screen.getByRole('button', { name: /12.*const token = 1/ }))
    expect(openFile).toHaveBeenCalledWith('src/app.ts', 12)
  })

  it('supports inline New file, Rename, and Delete to trash confirmation in the file tree', async () => {
    const entries: { name: string; kind: 'file' | 'directory' }[] = [
      { name: 'README.md', kind: 'file' },
    ]
    const openFile = vi.fn()
    const onPathRenamed = vi.fn()
    const onPathDeleted = vi.fn()
    const createFile = vi.fn(async (_cwd: string, rel: string) => {
      entries.push({ name: rel, kind: 'file' })
      return { ok: true, path: rel }
    })
    const renamePath = vi.fn(async (_cwd: string, from: string, to: string) => {
      const idx = entries.findIndex(e => e.name === from)
      if (idx !== -1) entries[idx] = { name: to, kind: 'file' }
      return { ok: true, path: to }
    })
    const deleteToTrash = vi.fn(async (_cwd: string, rel: string) => {
      const idx = entries.findIndex(e => e.name === rel)
      if (idx !== -1) entries.splice(idx, 1)
      return { ok: true }
    })

    render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        openFile={openFile}
        onPathRenamed={onPathRenamed}
        onPathDeleted={onPathDeleted}
        listDir={async () => ({ ok: true, entries: [...entries] })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        createFile={createFile}
        createDir={async (_cwd, rel) => ({ ok: true, path: rel })}
        renamePath={renamePath}
        deleteToTrash={deleteToTrash}
        t={t}
      />,
    )
    await screen.findByText('README.md')

    // New file via toolbar button.
    fireEvent.click(screen.getByRole('button', { name: 'New file' }))
    const createInput = screen.getByPlaceholderText('Enter name…') as HTMLInputElement
    fireEvent.change(createInput, { target: { value: 'notes.ts' } })
    fireEvent.keyDown(createInput, { key: 'Enter' })
    await waitFor(() => {
      expect(createFile).toHaveBeenCalledWith('/tmp/proj', 'notes.ts')
    })
    await screen.findByText('notes.ts')
    expect(openFile).toHaveBeenCalledWith('notes.ts')

    // Rename via context menu.
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /notes\.ts/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const renameInput = screen.getByPlaceholderText('Enter name…') as HTMLInputElement
    fireEvent.change(renameInput, { target: { value: 'guide.ts' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })
    await waitFor(() => {
      expect(renamePath).toHaveBeenCalledWith('/tmp/proj', 'notes.ts', 'guide.ts')
    })
    expect(onPathRenamed).toHaveBeenCalledWith('notes.ts', 'guide.ts')
    await screen.findByText('guide.ts')

    // Delete to trash via context menu + confirmation modal.
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /guide\.ts/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to trash' }))
    const confirmBtn = await screen.findByRole('button', { name: 'Move to trash' })
    fireEvent.click(confirmBtn)
    await waitFor(() => {
      expect(deleteToTrash).toHaveBeenCalledWith('/tmp/proj', 'guide.ts')
    })
    expect(onPathDeleted).toHaveBeenCalledWith('guide.ts')
  })
})

describe('FilePreview', () => {
  it('shows the read error when readFile rejects', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="README.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => { throw new Error('unknown id') }}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the file.')).toBeTruthy()
  })

  it('renders markdown with codeLabels and images from readFileMedia', async () => {
    const { rerender } = render(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# Hello', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Rendered' }))
    expect(await screen.findByText('Hello')).toBeTruthy()
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => (
      `blob:preview-${blob instanceof Blob ? blob.type : 'unknown'}-${blob instanceof Blob ? blob.size : 0}`
    ))
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      rerender(
        <FilePreview
          sessionId={SID}
          relativePath="icon.png"
          active
          onDirtyChange={() => {}}
          registerSave={() => {}}
          readBuffer={() => undefined}
          writeBuffer={() => {}}
          useSessions={sel => sel(sessionList('/tmp/proj'))}
          listDir={async () => ({ ok: false })}
          readFile={async () => ({ ok: false })}
          readFileMedia={async () => ({ ok: true, mime: 'image/png', base64: 'aaaa' })}
          mentionFile={() => {}}
          writeFile={async () => ({ ok: true })}
          t={t}
        />,
      )
      const image = await screen.findByRole('img', { name: 'icon.png' })
      expect(image.getAttribute('src')).toBe('blob:preview-image/png-3')
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).not.toHaveBeenCalled()

      rerender(
        <FilePreview
          sessionId={SID}
          relativePath="next.webp"
          active
          onDirtyChange={() => {}}
          registerSave={() => {}}
          readBuffer={() => undefined}
          writeBuffer={() => {}}
          useSessions={sel => sel(sessionList('/tmp/proj'))}
          listDir={async () => ({ ok: false })}
          readFile={async () => ({ ok: false })}
          readFileMedia={async () => ({ ok: true, mime: 'image/webp', base64: 'bbbbbbbb' })}
          mentionFile={() => {}}
          writeFile={async () => ({ ok: true })}
          t={t}
        />,
      )
      const nextImage = await screen.findByRole('img', { name: 'next.webp' })
      expect(nextImage.getAttribute('src')).toBe('blob:preview-image/webp-6')
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-image/png-3')

      cleanup()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-image/webp-6')
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it('refreshes memoized markdown copy and footnote labels when the locale changes', async () => {
    localStorage.removeItem('dshd.renderMarkdown')
    const props: FilePreviewProps = {
      sessionId: SID, relativePath: 'note.md', active: true,
      onDirtyChange: () => {}, registerSave: () => {}, readBuffer: () => undefined, writeBuffer: () => {},
      useSessions: selector => selector(sessionList('/tmp/proj')), listDir: async () => ({ ok: false }),
      readFile: async () => ({ ok: true, text: '```text\nhello\n```\n\nnote[^n]\n\n[^n]: body', binary: false }),
      readFileMedia: async () => ({ ok: false }), mentionFile: () => {}, writeFile: async () => ({ ok: true }), t,
    }
    const view = render(<FilePreview {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Rendered' }))
    await screen.findByRole('button', { name: 'Copy' })
    const localized: FilePreviewProps['t'] = key => key === 'preview.copy' ? '复制代码'
      : key === 'preview.footnotes' ? '脚注标题' : t(key)
    view.rerender(<FilePreview {...props} t={localized} />)
    expect(await screen.findByRole('button', { name: '复制代码' })).toBeTruthy()
    expect(screen.getByText('脚注标题')).toBeTruthy()
    expect(screen.getByText('hello')).toBeTruthy()
    localStorage.removeItem('dshd.renderMarkdown')
  })

  it('shows the binary stub and the empty-cwd message', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="blob.bin"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList(undefined))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, binary: true, text: '' })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('A workspace is required to browse files.')).toBeTruthy()
  })

  it('shows truncated text, binary stub, and media errors', async () => {
    const { rerender } = render(
      <FilePreview
        sessionId={SID}
        relativePath="src/a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'const x = 1', binary: false, truncated: true })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('File is too large; showing the beginning.')).toBeTruthy()
    expect(screen.getByText('proj')).toBeTruthy()
    expect(screen.getByText('src')).toBeTruthy()
    expect(screen.queryByRole('heading')).toBeNull()
    expect(screen.getByText('const x = 1')).toBeTruthy()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="blob.bin"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, binary: true, text: '' })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('This binary file cannot be previewed.')).toBeTruthy()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="icon.png"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false, message: 'too large' })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('too large')).toBeTruthy()
  })

  it('ignores a late read after unmount and surfaces media failures', async () => {
    let finish!: (value: { ok: true; text: string; binary: false }) => void
    const pending = new Promise<{ ok: true; text: string; binary: false }>((resolve) => {
      finish = resolve
    })
    const { unmount } = render(
      <FilePreview
        sessionId={SID}
        relativePath="late.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={() => pending}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    unmount()
    finish({ ok: true, text: 'late', binary: false })
    const { rerender } = render(
      <FilePreview
        sessionId={SID}
        relativePath="icon.png"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => { throw new Error('media') }}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the file.')).toBeTruthy()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="photo.jpg"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: true, mime: 'image/jpeg', base64: 'bb', truncated: true })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('File is too large; showing the beginning.')).toBeTruthy()
    // A truncated image payload never renders a broken <img>.
    expect(screen.queryByRole('img')).toBeNull()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# Hi', binary: false, truncated: true })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('File is too large; showing the beginning.')).toBeTruthy()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="missing.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the file.')).toBeTruthy()
  })

  it('previews a file with no extension', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="LICENSE"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'mit', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByDisplayValue('mit')).toBeTruthy()
  })

  it('ignores a late image read and falls back when media or text fields are missing', async () => {
    let finish!: (value: { ok: true; mime: string; base64: string }) => void
    const pending = new Promise<{ ok: true; mime: string; base64: string }>((resolve) => {
      finish = resolve
    })
    const { unmount } = render(
      <FilePreview
        sessionId={SID}
        relativePath="icon.png"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={() => pending}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    unmount()
    finish({ ok: true, mime: 'image/png', base64: 'late' })
    let fail!: (error: Error) => void
    const rejecting = new Promise<never>((_, reject) => { fail = reject })
    const { unmount: unmountReject } = render(
      <FilePreview
        sessionId={SID}
        relativePath="icon.png"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={() => rejecting}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    unmountReject()
    fail(new Error('late-media'))
    let failText!: (error: Error) => void
    const rejectingText = new Promise<never>((_, reject) => { failText = reject })
    const { unmount: unmountText } = render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={() => rejectingText}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    unmountText()
    failText(new Error('late-text'))
    const { rerender } = render(
      <FilePreview
        sessionId={SID}
        relativePath="icon.png"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: true })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the file.')).toBeTruthy()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(screen.queryByText('Could not read the file.')).toBeNull()
    })
  })

  it('saves an edited text file and toggles markdown source', async () => {
    const writeFile = vi.fn(async () => ({ ok: true }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# Hello', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('note.md')
    fireEvent.change(editor, { target: { value: '# Saved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith('/tmp/proj', 'note.md', '# Saved', '# Hello')
    })
    fireEvent.click(screen.getByRole('button', { name: 'Rendered' }))
  })

  it('keeps keystrokes typed during an explicit save dirty instead of marking them saved', async () => {
    let finishWrite!: (result: { ok: boolean }) => void
    const writePending = new Promise<{ ok: boolean }>((resolve) => { finishWrite = resolve })
    // The debounced follow-up save (for the mid-flight keystrokes) stays
    // in flight so the assertions below observe the still-dirty state.
    const writeFile = vi.fn<(cwd: string, path: string, contents: string) => Promise<{ ok: boolean }>>()
      .mockReturnValueOnce(writePending)
      .mockReturnValue(new Promise<{ ok: boolean }>(() => {}))
    const writeBuffer = vi.fn()
    const onDirtyChange = vi.fn()
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={onDirtyChange}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={writeBuffer}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'saved snapshot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith('/tmp/proj', 'a.ts', 'saved snapshot', 'x')
    })
    // Keystrokes injected while the write is still in flight.
    fireEvent.change(screen.getByLabelText('a.ts'), { target: { value: 'saved snapshot plus' } })
    await act(async () => { finishWrite({ ok: true }) })
    // Only the written snapshot is confirmed; the newer draft stays dirty.
    await waitFor(() => {
      expect(writeBuffer).toHaveBeenCalledWith({ text: 'saved snapshot', draft: 'saved snapshot plus' })
    })
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('saved snapshot plus')
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    expect((screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows the write error when save fails', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: false, message: 'disk full' })}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'y' } })
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    fireEvent.click(save)
    const failure = await screen.findByRole('alert')
    expect(within(failure).getByText('disk full')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('y')
    expect(save.isConnected).toBe(true)
    expect(save.disabled).toBe(false)
    expect(within(failure).getByRole('button', { name: 'Save' })).not.toBe(save)
  })

  it('keeps characters typed during an explicit save dirty instead of marking them saved', async () => {
    let disk = 'base'
    const writes: string[] = []
    let releaseWrite!: () => void
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve })
    const writeFile = vi.fn(async (_cwd: string, _path: string, contents: string) => {
      writes.push(contents)
      if (writes.length === 1) await gate
      disk = contents
      return { ok: true }
    })
    const writeBuffer = vi.fn()
    render(
      <FilePreview
        sessionId={SID}
        relativePath="race.txt"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={writeBuffer}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: disk, binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('race.txt')
    fireEvent.change(editor, { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => { expect(writeFile).toHaveBeenCalledTimes(1) })
    // Inject characters while the explicit save's write is still in flight.
    fireEvent.change(editor, { target: { value: 'first+typed' } })
    releaseWrite()
    await waitFor(() => {
      // The written snapshot becomes the baseline; the newer draft stays dirty.
      expect(writeBuffer).toHaveBeenCalledWith({ text: 'first', draft: 'first+typed' })
    })
    expect((screen.getByLabelText('race.txt') as HTMLTextAreaElement).value).toBe('first+typed')
    // The debounced follow-up write persists the newer draft; nothing is lost.
    await waitFor(() => { expect(writes).toContain('first+typed') }, { timeout: 3000 })
  }, 10_000)

  it('keeps an unsaved draft when the parent stays mounted but hidden', async () => {
    const { rerender } = render(
      <div data-keep-alive hidden={false}>
        <FilePreview
          sessionId={SID}
          relativePath="a.ts"
          active
          onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
          useSessions={sel => sel(sessionList('/tmp/proj'))}
          listDir={async () => ({ ok: false })}
          readFile={async () => ({ ok: true, text: 'x', binary: false })}
          readFileMedia={async () => ({ ok: false })}
          mentionFile={() => {}}
          writeFile={async () => ({ ok: true })}
          t={t}
        />
      </div>,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'unsaved keep-alive' } })
    rerender(
      <div data-keep-alive hidden>
        <FilePreview
          sessionId={SID}
          relativePath="a.ts"
          active
          onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
          useSessions={sel => sel(sessionList('/tmp/proj'))}
          listDir={async () => ({ ok: false })}
          readFile={async () => ({ ok: true, text: 'x', binary: false })}
          readFileMedia={async () => ({ ok: false })}
          mentionFile={() => {}}
          writeFile={async () => ({ ok: true })}
          t={t}
        />
      </div>,
    )
    expect((document.querySelector('[data-keep-alive] textarea') as HTMLTextAreaElement).value).toBe('unsaved keep-alive')
    rerender(
      <div data-keep-alive hidden={false}>
        <FilePreview
          sessionId={SID}
          relativePath="a.ts"
          active
          onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
          useSessions={sel => sel(sessionList('/tmp/proj'))}
          listDir={async () => ({ ok: false })}
          readFile={async () => ({ ok: true, text: 'x', binary: false })}
          readFileMedia={async () => ({ ok: false })}
          mentionFile={() => {}}
          writeFile={async () => ({ ok: true })}
          t={t}
        />
      </div>,
    )
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('unsaved keep-alive')
  })

  it('keeps the editor when writeFile throws', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => { throw new Error('locked') }}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'kept' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Could not save the file.')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('kept')
  })

  it('uses the write error copy when save fails without a message', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: false })}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'z' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Could not save the file.')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('z')
  })
  it('keeps dirty reporting when cwd becomes undefined', async () => {
    const onDirtyChange = vi.fn()
    const { rerender } = render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={onDirtyChange}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'dirty' } })
    await waitFor(() => { expect(onDirtyChange).toHaveBeenCalledWith(true) })
    onDirtyChange.mockClear()
    rerender(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={onDirtyChange}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList(undefined))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('A workspace is required to browse files.')).toBeTruthy()
    // Dirty must not flip to false when cwd disappears (confirm still protects the buffer).
    expect(onDirtyChange).not.toHaveBeenCalledWith(false)
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('dirty')
  })

  it('keeps a dirty draft when disk content changes under the buffer', async () => {
    let disk = 'v1'
    const buffer = { text: 'v1', draft: 'edited' }
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => buffer}
        writeBuffer={(next) => {
          if (next === null) {
            buffer.text = ''
            buffer.draft = ''
            return
          }
          buffer.text = next.text
          buffer.draft = next.draft
        }}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: disk, binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByLabelText('a.ts')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    disk = 'v2'
    cleanup()
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => buffer}
        writeBuffer={(next) => {
          if (next === null) {
            buffer.text = ''
            buffer.draft = ''
            return
          }
          buffer.text = next.text
          buffer.draft = next.draft
        }}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: disk, binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByLabelText('a.ts')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    expect(buffer.text).toBe('v1')
    expect(await screen.findByText('File changed on disk. Autosave paused.')).toBeTruthy()
    expect(buffer.draft).toBe('edited')
  })

  it('saves with Ctrl+S when the editor is dirty', async () => {
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'saved-by-key' } })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    })
    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith('/tmp/proj', 'a.ts', 'saved-by-key', 'x')
    })
  })
  it('keeps a dirty buffer when readFile fails after remount', async () => {
    const buffer = { text: 'v1', draft: 'edited' }
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => buffer}
        writeBuffer={(next) => {
          if (next === null) {
            buffer.text = ''
            buffer.draft = ''
            return
          }
          buffer.text = next.text
          buffer.draft = next.draft
        }}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false, message: 'gone' })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('gone')).toBeTruthy()
    expect(buffer.draft).toBe('edited')
    expect(buffer.text).toBe('v1')
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
  })

  it('prevents a close save after the last read failed', async () => {
    let save: (() => Promise<boolean>) | null = null
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={(next) => { save = next }}
        readBuffer={() => ({ text: 'v1', draft: 'edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false, message: 'gone' })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    expect(await screen.findByText('gone')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    await act(async () => {
      expect(await save?.()).toBe(false)
    })
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('lets a dirty markdown draft switch to source after the last read failed', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => ({ text: '# v1', draft: '# edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: false, message: 'gone' })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('gone')).toBeTruthy()
    expect((await screen.findByLabelText('note.md') as HTMLTextAreaElement).value).toBe('# edited')
  })

  it('keeps a dirty draft editable but not saveable after a truncated reread', async () => {
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => ({ text: 'v1', draft: 'edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'v1-prefix', binary: false, truncated: true })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the full text on disk. Autosave paused; draft retained.')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Overwrite disk with draft' })).toBeNull()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('lets a dirty markdown draft switch to source after a truncated reread', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => ({ text: '# v1', draft: '# edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# v1-prefix', binary: false, truncated: true })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the full text on disk. Autosave paused; draft retained.')).toBeTruthy()
    expect((await screen.findByLabelText('note.md') as HTMLTextAreaElement).value).toBe('# edited')
  })

  it('keeps a dirty draft editable but not saveable after a binary reread', async () => {
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => ({ text: 'v1', draft: 'edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, binary: true, text: '' })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    expect(await screen.findByText('Could not read the full text on disk. Autosave paused; draft retained.')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Overwrite disk with draft' })).toBeNull()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('lets a dirty markdown draft switch to source when cwd is missing', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => ({ text: '# v1', draft: '# edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList(undefined))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# v1', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByText('A workspace is required to browse files.')).toBeTruthy()
    expect((await screen.findByLabelText('note.md') as HTMLTextAreaElement).value).toBe('# edited')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('does not mount the editor until the first read settles', async () => {
    let resolveRead: ((value: { ok: true; text: string; binary: false }) => void) | undefined
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={() => new Promise(resolve => { resolveRead = resolve })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(screen.queryByLabelText('a.ts')).toBeNull()
    await act(async () => {
      resolveRead?.({ ok: true, text: 'from-disk', binary: false })
    })
    expect(await screen.findByLabelText('a.ts')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('from-disk')
  })

  it('keeps autosave and Save blocked until the user reviews the current disk version', async () => {
    let disk = 'v1'
    const writeFile = vi.fn(async (_cwd: string, _path: string, text: string) => {
      disk = text
      return { ok: true as const }
    })
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: disk, binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'mine' } })
    disk = 'theirs'
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const failure = await screen.findByRole('alert')
    expect(within(failure).getByText('File changed on disk. Autosave paused.')).toBeTruthy()
    expect(writeFile).not.toHaveBeenCalled()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('mine')
    fireEvent.change(editor, { target: { value: 'mine again' } })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)) })
    expect(writeFile).not.toHaveBeenCalled()
    disk = 'third'
    fireEvent.click(within(failure).getByRole('button', { name: 'Overwrite disk' }))
    fireEvent.click(within(failure).getByText('Compare changes'))
    await waitFor(() => { expect(failure.querySelector('pre')?.textContent).toBe('third') })
    expect(writeFile).not.toHaveBeenCalled()
    fireEvent.click(within(failure).getByRole('button', { name: 'Overwrite disk' }))
    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith('/tmp/proj', 'a.ts', 'mine again', 'third')
    })
  })

  it('does not reread while inactive and rereads on activate without dropping the draft', async () => {
    let disk = 'v1'
    const reads: string[] = []
    const buffer = { text: 'v1', draft: 'edited' }
    const preview = (active: boolean) => (
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active={active}
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => buffer}
        writeBuffer={(next) => {
          if (next === null) {
            buffer.text = ''
            buffer.draft = ''
            return
          }
          buffer.text = next.text
          buffer.draft = next.draft
        }}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => {
          reads.push(disk)
          return { ok: true, text: disk, binary: false }
        }}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />
    )
    const { rerender } = render(preview(false))
    expect(await screen.findByLabelText('a.ts')).toBeTruthy()
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    expect(reads).toEqual([])
    disk = 'v2'
    rerender(preview(false))
    expect(reads).toEqual([])
    rerender(preview(true))
    await waitFor(() => { expect(reads).toEqual(['v2']) })
    expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('edited')
    expect(buffer.text).toBe('v1')
    expect(buffer.draft).toBe('edited')
    fireEvent.change(screen.getByLabelText('a.ts'), { target: { value: 'later' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use disk version' }))
    await waitFor(() => { expect((screen.getByLabelText('a.ts') as HTMLTextAreaElement).value).toBe('v2') })
    expect(buffer.draft).toBe('')
  })

  it('does not save with Ctrl+S while the tab is inactive', async () => {
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active={false}
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => ({ text: 'x', draft: 'edited' })}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    expect(await screen.findByLabelText('a.ts')).toBeTruthy()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    })
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('autosaves the latest draft after 500ms', async () => {
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.change(editor, { target: { value: 'latest text' } })
    expect(writeFile).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(500)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeFile).toHaveBeenCalledWith('/tmp/proj', 'a.ts', 'latest text', 'x')
  })

  it('does not write a dirty draft when unmounted before autosave', async () => {
    const writeFile = vi.fn(async () => ({ ok: true as const }))
    const { unmount } = render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'discarded' } })
    unmount()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('does not write a discarded draft after a conflict', async () => {
    let disk = 'v1'
    const writeFile = vi.fn(async (_cwd: string, _path: string, text: string) => {
      disk = text
      return { ok: true as const }
    })
    const { unmount } = render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: disk, binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={writeFile}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.change(editor, { target: { value: 'mine' } })
    disk = 'theirs'
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('File changed on disk. Autosave paused.')).toBeTruthy()
    expect(writeFile).not.toHaveBeenCalled()
    unmount()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('shows the Source/Rendered toggle for mdx files', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="notes.mdx"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# Notes', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByRole('button', { name: 'Rendered' })).toBeTruthy()
    expect(await screen.findByLabelText('notes.mdx')).toBeTruthy()
  })

  it('toggles word wrap to pre-wrap on the editor', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'line', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('a.ts')
    fireEvent.click(screen.getByRole('button', { name: 'Word wrap' }))
    expect(localStorage.getItem('dshd.fileWordWrap')).toBe('1')
    expect(
      editor.className.split(/\s+/).some(name => /wrap/i.test(name))
      || getComputedStyle(editor).whiteSpace === 'pre-wrap',
    ).toBe(true)
  })

  it('renders markdown preview without rewriting task checkboxes in the draft', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="todo.md"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '- [ ] milk', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Rendered' }))
    expect(await screen.findByText('milk')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect((await screen.findByLabelText('todo.md') as HTMLTextAreaElement).value).toBe('- [ ] milk')
  })

  it('shows project and directory crumbs in the toolbar', async () => {
    render(
      <FilePreview
        sessionId={SID}
        relativePath="src/a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    expect(await screen.findByLabelText('src/a.ts')).toBeTruthy()
    const toolbar = document.querySelector('[data-file-preview]')?.firstElementChild
    expect(toolbar?.textContent).toContain('proj')
    expect(toolbar?.textContent).toContain('src')
  })

  it('opens the current file in the desktop floating preview', async () => {
    const previewOpenFileWindow = vi.fn(async () => ({ ok: true as const }))
    ;(window as Window & { shell?: unknown }).shell = { previewOpenFileWindow }
    render(
      <FilePreview
        sessionId={SID}
        relativePath="src/a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'x', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: en['preview.floating'] }))
    await waitFor(() => {
      expect(previewOpenFileWindow).toHaveBeenCalledWith({
        cwd: '/tmp/proj',
        relativePath: 'src/a.ts',
      })
    })
  })

  it.each([
    { inset: 0, wrapped: false },
    { inset: 12, wrapped: false },
    { inset: 12, wrapped: true },
  ])('centers a source line before first paint with inset $inset and wrap $wrapped', async ({ inset, wrapped }) => {
    if (wrapped) localStorage.setItem('dshd.fileWordWrap', '1')
    const rect = {
      x: 0,
      y: 100,
      width: 200,
      height: 40,
      top: 100,
      right: 200,
      bottom: 140,
      left: 0,
      toJSON: () => ({}),
    }
    let firstScrollTop: number | undefined
    const recordCommit = (): void => {
      firstScrollTop ??= screen.queryByLabelText<HTMLTextAreaElement>('a.ts')?.scrollTop
    }
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this instanceof HTMLTextAreaElement) return rect
      const height = wrapped && this.getAttribute('data-code-line') === '1' ? 60 : 20
      return { ...rect, height, bottom: rect.top + height }
    })
    Object.defineProperty(HTMLTextAreaElement.prototype, 'clientHeight', {
      configurable: true,
      get() { return 40 },
    })
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return 2_000 },
    })
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = originalGetComputedStyle(element)
      if (!(element instanceof HTMLTextAreaElement)) return style
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === 'lineHeight') return '20px'
          if (prop === 'paddingTop') return `${inset}px`
          return Reflect.get(target, prop, receiver)
        },
      })
    })
    try {
      render(
        <FilePreview
          sessionId={SID}
          relativePath="a.ts"
          active
          revealLine={3}
          revealRequestId={1}
          onDirtyChange={() => {}}
          registerSave={() => {}}
          readBuffer={() => undefined}
          writeBuffer={() => {}}
          useSessions={sel => sel(sessionList('/tmp/proj'))}
          listDir={async () => ({ ok: false })}
          readFile={async () => ({ ok: true, text: 'one\ntwo\nthree', binary: false })}
          readFileMedia={async () => ({ ok: false })}
          mentionFile={() => {}}
          writeFile={async () => ({ ok: true })}
          t={t}
        />,
        { wrapper: ({ children }) => <Profiler id="file-reveal" onRender={recordCommit}>{children}</Profiler> },
      )
      const textarea = await screen.findByLabelText('a.ts') as HTMLTextAreaElement
      expect(textarea.value).toBe('one\ntwo\nthree')
      const expected = resolveCenteredFileLineScrollTop({
        scrollTop: 0,
        scrollHeight: 2_000,
        viewportTop: 100,
        viewportHeight: 40,
        fileTop: inset,
        estimatedLine: { top: (wrapped ? 60 : 20) + 20, height: 20 },
      })
      expect(firstScrollTop).toBe(expected)
      expect(textarea.scrollTop).toBe(expected)
      expect(document.querySelector('[data-code-gutter]')?.scrollTop).toBe(expected)
      expect(document.querySelector('[data-code-highlight]')?.scrollTop).toBe(expected)
    } finally {
      rectSpy.mockRestore()
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'clientHeight')
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'scrollHeight')
      styleSpy.mockRestore()
    }
  })

  it('re-jumps from a scrolled textarea using fileTop 0', async () => {
    const rect = {
      x: 0,
      y: 100,
      width: 200,
      height: 40,
      top: 100,
      right: 200,
      bottom: 140,
      left: 0,
      toJSON: () => ({}),
    }
    const originalRect = HTMLTextAreaElement.prototype.getBoundingClientRect
    HTMLTextAreaElement.prototype.getBoundingClientRect = () => rect
    Object.defineProperty(HTMLTextAreaElement.prototype, 'clientHeight', {
      configurable: true,
      get() { return 40 },
    })
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return 2_000 },
    })
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = originalGetComputedStyle(element)
      if (!(element instanceof HTMLTextAreaElement)) return style
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === 'lineHeight') return '20px'
          if (prop === 'paddingTop') return '0px'
          return Reflect.get(target, prop, receiver)
        },
      })
    })
    const preview = (revealRequestId: number) => (
      <FilePreview
        sessionId={SID}
        relativePath="a.ts"
        active
        revealLine={3}
        revealRequestId={revealRequestId}
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'one\ntwo\nthree', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />
    )
    try {
      const view = render(preview(1))
      const textarea = await screen.findByLabelText('a.ts') as HTMLTextAreaElement
      act(() => { textarea.scrollTop = 200 })
      expect(textarea.scrollTop).toBe(200)
      view.rerender(preview(2))
      const expected = resolveCenteredFileLineScrollTop({
        scrollTop: 200,
        scrollHeight: 2_000,
        viewportTop: 100,
        viewportHeight: 40,
        fileTop: 0,
        estimatedLine: { top: (3 - 1) * 20, height: 20 },
      })
      const accumulated = resolveCenteredFileLineScrollTop({
        scrollTop: 200,
        scrollHeight: 2_000,
        viewportTop: 100,
        viewportHeight: 40,
        fileTop: 200,
        estimatedLine: { top: (3 - 1) * 20, height: 20 },
      })
      expect(accumulated).not.toBe(expected)
      await waitFor(() => {
        expect(textarea.scrollTop).toBe(expected)
      })
    } finally {
      HTMLTextAreaElement.prototype.getBoundingClientRect = originalRect
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'clientHeight')
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'scrollHeight')
      styleSpy.mockRestore()
    }
  })

  it('switches markdown from rendered to source for a line reveal', async () => {
    localStorage.setItem('dshd.renderMarkdown', '1')
    render(
      <FilePreview
        sessionId={SID}
        relativePath="note.md"
        active
        revealLine={2}
        revealRequestId={1}
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: '# Hello\nsecond', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    const textarea = await screen.findByLabelText('note.md') as HTMLTextAreaElement
    expect(textarea.value).toBe('# Hello\nsecond')
    expect(screen.queryByRole('heading', { name: 'Hello' })).toBeNull()
  })

  it('adds a selected line range to the composer as a fenced file comment', async () => {
    const appendComposerText = vi.fn()
    render(
      <FilePreview
        sessionId={SID}
        relativePath="src/a.ts"
        active
        onDirtyChange={() => {}}
        registerSave={() => {}}
        readBuffer={() => undefined}
        writeBuffer={() => {}}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={async () => ({ ok: false })}
        readFile={async () => ({ ok: true, text: 'one\ntwo\nthree', binary: false })}
        readFileMedia={async () => ({ ok: false })}
        mentionFile={() => {}}
        appendComposerText={appendComposerText}
        writeFile={async () => ({ ok: true })}
        t={t}
      />,
    )
    const editor = await screen.findByLabelText('src/a.ts') as HTMLTextAreaElement
    expect(screen.queryByRole('button', { name: "Add to session" })).toBeNull()
    editor.focus()
    editor.setSelectionRange(0, 8)
    fireEvent.select(editor)
    expect(screen.getByRole('button', { name: "Add to session" })).toBeTruthy()
    editor.setSelectionRange(0, 0)
    fireEvent.select(editor)
    expect(screen.queryByRole('button', { name: "Add to session" })).toBeNull()
    editor.setSelectionRange(0, 8)
    fireEvent.select(editor)
    fireEvent.mouseDown(screen.getByRole('button', { name: "Add to session" }))
    fireEvent.click(screen.getByRole('button', { name: "Add to session" }))
    expect(appendComposerText).toHaveBeenCalledTimes(1)
    const payload = appendComposerText.mock.calls[0]?.[1] as string
    expect(appendComposerText.mock.calls[0]?.[0]).toBe(SID)
    expect(payload).toContain('L1 to L2')
    expect(payload).toContain('`src/a.ts`')
    expect(payload).toContain('```text')
    expect(payload).toContain('one\ntwo')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('button', { name: "Add to session" })).toBeNull()
  })
})

describe('FilesPanel bounded file search and FileTree virtualization', () => {
  it('uses searchFiles IPC with cancellation, renders search.truncated and localized search.empty', async () => {
    const cancelSearch = vi.fn(async () => ({ ok: true as const }))
    let resolveFirst!: (value: SearchFilesResult) => void
    const searchFiles = vi.fn((_cwd: string, options?: SearchFilesOptions) => {
      if (options?.query === 'first') {
        return new Promise<SearchFilesResult>((resolve) => {
          resolveFirst = resolve
        })
      }
      if (options?.query === 'trunc') {
        return Promise.resolve<SearchFilesResult>({
          ok: true,
          files: ['src/truncated.ts'],
          truncated: true,
        })
      }
      return Promise.resolve<SearchFilesResult>({ ok: true, files: [], truncated: false })
    })

    const { container, rerender } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        writeFile={async () => ({ ok: true })}
        searchFiles={searchFiles}
        cancelSearch={cancelSearch}
        openFile={() => {}}
        mentionFile={() => {}}
        t={t}
      />,
    )
    await screen.findByText('README.md')

    const input = screen.getByPlaceholderText(en['search'])
    fireEvent.change(input, { target: { value: 'first' } })
    await waitFor(() => expect(searchFiles).toHaveBeenCalledTimes(1))
    const firstSearchId = searchFiles.mock.calls[0]?.[1]?.searchId
    expect(firstSearchId).toBeTruthy()

    // Changing query cancels the in-flight search and renders truncated results
    fireEvent.change(input, { target: { value: 'trunc' } })
    await waitFor(() => {
      expect(cancelSearch).toHaveBeenCalledWith(firstSearchId)
    })
    expect(await screen.findByText('src/truncated.ts')).toBeTruthy()
    expect(container.querySelector('[data-files-search-truncated]')?.textContent).toBe(en['search.truncated'])

    // Stale first response resolving later must be ignored
    act(() => {
      resolveFirst({ ok: true, files: ['stale.ts'], truncated: false })
    })
    expect(screen.queryByText('stale.ts')).toBeNull()

    // Zero-match query shows localized search.empty in en and zh
    fireEvent.change(input, { target: { value: 'zzzz-no-match' } })
    await waitFor(() => {
      expect(container.querySelector('[data-files-search-empty]')?.textContent).toBe(en['search.empty'])
    })

    const tZh: FilesPanelProps['t'] = key => (zh as Record<string, string>)[key] ?? key
    rerender(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        writeFile={async () => ({ ok: true })}
        searchFiles={searchFiles}
        cancelSearch={cancelSearch}
        openFile={() => {}}
        mentionFile={() => {}}
        t={tZh}
      />,
    )
    await waitFor(() => {
      expect(container.querySelector('[data-files-search-empty]')?.textContent).toBe(zh['search.empty'])
    })
  })

  it('fallback client BFS search does not mutate expanded folder state after clearing search', async () => {
    const { container } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        writeFile={async () => ({ ok: true })}
        openFile={() => {}}
        mentionFile={() => {}}
        t={t}
      />,
    )
    await screen.findByText('src')
    // Initially `src` is collapsed so `index.ts` is not visible
    expect(screen.queryByText('index.ts')).toBeNull()

    const input = screen.getByPlaceholderText(en['search'])
    fireEvent.change(input, { target: { value: 'index' } })
    expect(await screen.findByText('src/index.ts')).toBeTruthy()

    // Clearing search restores the tree with `src` still collapsed
    fireEvent.change(input, { target: { value: '' } })
    await screen.findByText('README.md')
    const srcNode = container.querySelector('[data-item-path="src"]')
    expect(srcNode?.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('index.ts')).toBeNull()
  })

  it('debounces rapid searchFiles keystrokes, clears immediately on empty query, and retains prior results while pending without flicker', async () => {
    const cancelSearch = vi.fn(async () => ({ ok: true as const }))
    let resolveApp!: (value: SearchFilesResult) => void
    let resolveNarrow!: (value: SearchFilesResult) => void
    let resolveDisjoint!: (value: SearchFilesResult) => void
    const searchFiles = vi.fn((_cwd: string, options?: SearchFilesOptions) => {
      if (options?.query === 'app') {
        return new Promise<SearchFilesResult>((resolve) => { resolveApp = resolve })
      }
      if (options?.query === 'app-u') {
        return new Promise<SearchFilesResult>((resolve) => { resolveNarrow = resolve })
      }
      if (options?.query === 'readme') {
        return new Promise<SearchFilesResult>((resolve) => { resolveDisjoint = resolve })
      }
      return Promise.resolve<SearchFilesResult>({ ok: true, files: [], truncated: false })
    })

    const { container } = render(
      <FilesPanel
        sessionId={SID}
        useSessions={sel => sel(sessionList('/tmp/proj'))}
        listDir={listDirFake}
        readFile={async () => ({ ok: false })}
        readFileMedia={async () => ({ ok: false })}
        writeFile={async () => ({ ok: true })}
        searchFiles={searchFiles}
        cancelSearch={cancelSearch}
        openFile={() => {}}
        mentionFile={() => {}}
        t={t}
      />,
    )
    await screen.findByText('README.md')

    vi.useFakeTimers()
    const input = screen.getByPlaceholderText(en['search'])

    // Rapid typing collapses into a single debounced IPC call.
    fireEvent.change(input, { target: { value: 'a' } })
    act(() => { vi.advanceTimersByTime(60) })
    fireEvent.change(input, { target: { value: 'ap' } })
    act(() => { vi.advanceTimersByTime(60) })
    fireEvent.change(input, { target: { value: 'app' } })
    act(() => { vi.advanceTimersByTime(FILE_SEARCH_DEBOUNCE_MS - 1) })
    expect(searchFiles).not.toHaveBeenCalled()
    expect(cancelSearch).not.toHaveBeenCalled()
    // First search with no prior results shows pending status, never empty-results flicker.
    expect(screen.getByRole('status').textContent).toBe(en['search.pending'])
    expect(container.querySelector('[data-files-search-empty]')).toBeNull()

    act(() => { vi.advanceTimersByTime(1) })
    expect(searchFiles).toHaveBeenCalledTimes(1)
    expect(searchFiles).toHaveBeenLastCalledWith('/tmp/proj', expect.objectContaining({ query: 'app' }))

    await act(async () => {
      resolveApp({ ok: true, files: ['src/app.ts', 'src/app-utils.ts'], truncated: false })
      await Promise.resolve()
    })
    expect(screen.getByText('src/app.ts')).toBeTruthy()
    expect(screen.getByText('src/app-utils.ts')).toBeTruthy()

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const topResult = document.activeElement!
    fireEvent.keyDown(topResult, { key: 'ArrowDown' })
    expect(document.activeElement).not.toBe(topResult)
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(topResult)
    fireEvent.keyDown(topResult, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(input)

    // Narrowing query keeps matching prior results mounted while pending (no blank screen or empty state).
    fireEvent.change(input, { target: { value: 'app-u' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(input)
    expect(screen.getByText('src/app-utils.ts')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('')
    expect(container.querySelector('[data-files-search-empty]')).toBeNull()
    expect(container.querySelector('[data-files-search-pending="true"]')).toBeTruthy()

    act(() => { vi.advanceTimersByTime(FILE_SEARCH_DEBOUNCE_MS) })
    expect(searchFiles).toHaveBeenCalledTimes(2)
    expect(screen.getByText('src/app-utils.ts')).toBeTruthy()

    await act(async () => {
      resolveNarrow({ ok: true, files: ['src/app-utils.ts'], truncated: false })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-files-search-pending]')).toBeNull()

    // Switching to a disjoint query keeps prior results visible while pending instead of flashing blank/empty.
    fireEvent.change(input, { target: { value: 'readme' } })
    expect(screen.getByText('src/app-utils.ts')).toBeTruthy()
    expect(container.querySelector('[data-files-search-empty]')).toBeNull()
    expect(container.querySelector('[data-files-search-pending="true"]')).toBeTruthy()

    act(() => { vi.advanceTimersByTime(FILE_SEARCH_DEBOUNCE_MS) })
    expect(searchFiles).toHaveBeenCalledTimes(3)
    const inflightId = searchFiles.mock.calls[2]?.[1]?.searchId
    expect(inflightId).toBeTruthy()

    // Clearing the query cancels the in-flight search and restores the FileTree immediately.
    fireEvent.change(input, { target: { value: '' } })
    expect(cancelSearch).toHaveBeenCalledWith(inflightId)
    expect(screen.getByText('README.md')).toBeTruthy()
    expect(screen.getByText('src')).toBeTruthy()
    expect(screen.queryByText('src/app-utils.ts')).toBeNull()

    // Late resolution from the cancelled request is ignored.
    await act(async () => {
      resolveDisjoint({ ok: true, files: ['README.md'], truncated: false })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-files-search-pending]')).toBeNull()
    expect(screen.getByText('src')).toBeTruthy()
  })

  it('virtualizes large FileTree lists so mounted DOM rows stay bounded', () => {
    const largeRoot = Array.from({ length: 1_000 }, (_, i) => {
      const name = `file-${String(i).padStart(4, '0')}.ts`
      return { name, path: name, kind: 'file' as const }
    })
    const { container } = render(
      <FileTree
        entries={largeRoot}
        expanded={new Set()}
        childrenByPath={{}}
        onToggle={() => {}}
        onOpenFile={() => {}}
        onMention={() => {}}
      />,
    )
    const mountedItems = container.querySelectorAll('[data-item-path]')
    expect(mountedItems.length).toBeGreaterThan(0)
    expect(mountedItems.length).toBeLessThan(100)
    expect(screen.getByText('file-0000.ts')).toBeTruthy()
    expect(screen.queryByText('file-0999.ts')).toBeNull()
  })
})
