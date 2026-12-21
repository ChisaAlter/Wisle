import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronRightOutline14,
  IconPlusOutline16,
  IconProjectAddOutline16,
  IconRefreshOutline16,
  Input,
  Modal,
  Toast,
  Tooltip,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UseSessions } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { serializeComposerFileLink } from './composerMention.ts'
import { FileTree, joinRel, type FileTreeInlineEdit, type TreeEntry } from './FileTree.tsx'
import { NS } from './locales.ts'
import { getProjectFilePickerMatches, type ProjectEntry } from './projectFilePicker.ts'
import {
  isRemoteFilesSession,
  isRemoteSessionId,
  type FilesShellInjected,
  type ListDirResult,
  type SearchFileResult,
  type SearchLineMatch,
} from './shell.ts'
import css from './FilesPanel.module.css'

const SEARCH_LISTING_CONCURRENCY = 4
const CLIENT_SEARCH_MAX_DIRS = 500
const CLIENT_SEARCH_MAX_FILES = 5_000
/** Debounce window for main-process `shell:search-files` queries. */
export const FILE_SEARCH_DEBOUNCE_MS = 180
const CONTENT_SEARCH_DEBOUNCE_MS = 180

type PanelMode = 'files' | 'search'

function isValidEntryName(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return false
  if (trimmed.toLowerCase() === '.git') return false
  if (/[\\/\0\r\n]/.test(trimmed)) return false
  return true
}

function parentDirOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/')
  return slash === -1 ? '' : relativePath.slice(0, slash)
}

function renderHighlightedSnippet(match: SearchLineMatch): ReactNode {
  const start = Math.max(0, Math.min(match.column - 1, match.preview.length))
  const end = Math.max(start, Math.min(start + match.length, match.preview.length))
  if (end <= start) return match.preview
  return (
    <>
      {match.preview.slice(0, start)}
      <mark className={css.matchHighlight}>{match.preview.slice(start, end)}</mark>
      {match.preview.slice(end)}
    </>
  )
}

/** Share the four IPC slots across root, expansion and cancelled search walks. */
function directoryLister(listDir: FilesShellInjected['listDir']) {
  let active = 0
  const pending: {
    cwd: string
    path: string
    sessionId: string | undefined
    cancelled: () => boolean
    resolve: (value: ListDirResult | undefined) => void
    reject: (error: unknown) => void
  }[] = []
  const drain = (): void => {
    while (active < SEARCH_LISTING_CONCURRENCY && pending.length > 0) {
      const request = pending.shift()
      if (request === undefined) break
      if (request.cancelled()) {
        request.resolve(undefined)
        continue
      }
      active += 1
      const finish = (): void => {
        active -= 1
        drain()
      }
      try {
        const call = request.sessionId === undefined
          ? listDir(request.cwd, request.path)
          : listDir(request.cwd, request.path, request.sessionId)
        void call.then(request.resolve, request.reject).finally(finish)
      } catch (error: unknown) {
        request.reject(error)
        finish()
      }
    }
  }
  return (cwd: string, path: string, cancelled: () => boolean, sessionId?: string): Promise<ListDirResult | undefined> =>
    new Promise((resolve, reject) => {
      pending.push({ cwd, path, sessionId, cancelled, resolve, reject })
      drain()
    })
}

export interface FilesPanelProps extends PropsLocale<typeof NS>, FilesShellInjected {
  sessionId: string | undefined
  useSessions: UseSessions
  openFile: (relativePath: string, line?: number) => void | Promise<void>
  onPathRenamed?: ((oldRelativePath: string, newRelativePath: string) => void) | undefined
  onPathDeleted?: ((relativePath: string) => void) | undefined
  /** Workspace root override for a caller that owns the Session (the Sidebar adapter). */
  workspaceCwd?: string | undefined
}

/** Props the Sidebar adapter needs from its tab plus the shared shell face. */
export interface SidebarFilesPanelProps extends PropsLocale<typeof NS>, FilesShellInjected {
  sessionId: string | undefined
  useSessions: UseSessions
  openWorkspaceFile: (sessionId: string, cwd: string, relativePath: string, line?: number) => Promise<void>
  onWorkspacePathRenamed?: ((sessionId: string, cwd: string, oldRelativePath: string, newRelativePath: string) => void) | undefined
  onWorkspacePathDeleted?: ((sessionId: string, cwd: string, relativePath: string) => void) | undefined
}

/**
 * Adapt one Sidebar Files tab to the existing tree panel.
 *
 * The tree's own state and behavior are unchanged; only its session and file
 * open callback come from the tab that owns it, so a click opens the resource
 * in that same tab's session.
 * @param props - live tab information, shell face, and copy.
 * @returns the Desktop file tree.
 */
export function SidebarFilesPanel(props: SidebarFilesPanelProps): ReactNode {
  const { sessionId, useSessions, openWorkspaceFile, onWorkspacePathRenamed, onWorkspacePathDeleted, t, ...injected } = props
  const cwd = useSessions(state => sessionId === undefined
    ? undefined
    : sessionWorkingDirectory(state.byId[sessionId as SessionId]))
  const openFile = async (relativePath: string, line?: number): Promise<void> => {
    const openCwd = cwd ?? (isRemoteSessionId(sessionId) ? '' : undefined)
    if (openCwd === undefined || sessionId === undefined) return
    if (line === undefined) await openWorkspaceFile(sessionId, openCwd, relativePath)
    else await openWorkspaceFile(sessionId, openCwd, relativePath, line)
  }
  const handleRenamed = onWorkspacePathRenamed === undefined || cwd === undefined || sessionId === undefined
    ? undefined
    : (oldRelativePath: string, newRelativePath: string): void => {
        onWorkspacePathRenamed(sessionId, cwd, oldRelativePath, newRelativePath)
      }
  const handleDeleted = onWorkspacePathDeleted === undefined || cwd === undefined || sessionId === undefined
    ? undefined
    : (relativePath: string): void => {
        onWorkspacePathDeleted(sessionId, cwd, relativePath)
      }
  return (
    <FilesPanel
      {...injected}
      useSessions={useSessions}
      sessionId={sessionId}
      openFile={openFile}
      onPathRenamed={handleRenamed}
      onPathDeleted={handleDeleted}
      workspaceCwd={cwd}
      t={t}
    />
  )
}

function currentCwd(
  sessionId: string | undefined,
  useSessions: UseSessions,
): string | undefined {
  return useSessions((s) => {
    if (sessionId !== undefined) return sessionWorkingDirectory(s.byId[sessionId as SessionId])
    const id = Object.values(s.byId)
      .find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
    const next = id === undefined ? undefined : sessionWorkingDirectory(s.byId[id])
    return next ? next : undefined
  })
}

function toTree(parent: string, entries: { name: string; kind: 'file' | 'directory' }[]): TreeEntry[] {
  return entries.map(entry => ({ ...entry, path: joinRel(parent, entry.name) }))
}

function absoluteOf(cwd: string, relativePath: string): string {
  const root = cwd.replaceAll('\\', '/').replace(/\/+$/, '')
  /* v8 ignore next -- the tree copies entry paths, never the empty workspace root. */
  if (relativePath === '') return root
  return `${root}/${relativePath}`
}

function collectFiles(
  root: readonly TreeEntry[],
  childrenByPath: Record<string, TreeEntry[]>,
): ProjectEntry[] {
  const files: ProjectEntry[] = []
  const visit = (entries: readonly TreeEntry[]): void => {
    for (const entry of entries) {
      if (entry.kind === 'file') files.push({ kind: 'file', path: entry.path })
      else visit(childrenByPath[entry.path] ?? [])
    }
  }
  visit(root)
  return files
}

function remapPathKey(key: string, oldPath: string, newPath: string): string {
  if (key === oldPath) return newPath
  if (key.startsWith(`${oldPath}/`)) return `${newPath}${key.slice(oldPath.length)}`
  return key
}

/**
 * Workspace file tree occupant of `surfaces.files`. Clicking a file opens a
 * `file:` surface through the owner `openFile` callback. A root listing in
 * flight shows `listing` instead of `empty.dir`. Entering search walks the
 * tree once (uncapped DFS) and caches it; keystrokes filter that cache in
 * memory. Refresh reloads the root listing; while a search query is active it
 * re-walks that search instead of dropping nested matches. Mention is omitted
 * without a session id. A nested
 * `listDir` failure keeps the tree and shows a banner; only the workspace-root
 * listing replaces the tree.
 * @param props - session-maybe seats, listing IPC, locale, and openFile.
 * @returns the files panel.
 */
export function FilesPanel({
  sessionId,
  useSessions,
  openFile,
  onPathRenamed,
  onPathDeleted,
  listDir,
  createFile,
  createDir,
  renamePath,
  deleteToTrash,
  searchFiles,
  searchContent,
  cancelSearch,
  mentionFile,
  listEditors,
  openInEditor,
  showItemInFolder,
  openWithSystemDefault,
  workspaceCwd,
  t,
}: FilesPanelProps): ReactNode {
  const activeSessionId = useSessions((s) => {
    if (sessionId !== undefined) return sessionId
    return Object.values(s.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
  })
  const activeSessionMeta = useSessions(s => (
    activeSessionId === undefined ? undefined : s.byId[activeSessionId as SessionId]
  ))
  const isRemote = isRemoteFilesSession(activeSessionId, activeSessionMeta)
  const remoteListSessionId = isRemote ? activeSessionId : undefined
  const effectiveCreateFile = isRemote ? undefined : createFile
  const effectiveCreateDir = isRemote ? undefined : createDir
  const effectiveRenamePath = isRemote ? undefined : renamePath
  const effectiveDeleteToTrash = isRemote ? undefined : deleteToTrash
  const effectiveSearchFiles = isRemote ? undefined : searchFiles
  const effectiveSearchContent = isRemote ? undefined : searchContent
  const effectiveListEditors = isRemote ? undefined : listEditors
  const effectiveOpenInEditor = isRemote ? undefined : openInEditor
  const effectiveShowItemInFolder = isRemote ? undefined : showItemInFolder
  const effectiveOpenWithSystemDefault = isRemote ? undefined : openWithSystemDefault
  const selectedCwd = currentCwd(sessionId, useSessions)
  const rawCwd = workspaceCwd ?? selectedCwd
  const cwd = rawCwd ?? (isRemote ? '' : undefined)
  const scopeKey = `${activeSessionId ?? ''}\0${cwd ?? ''}`
  const [mode, setMode] = useState<PanelMode>('files')
  const [root, setRoot] = useState<TreeEntry[]>([])
  const [listing, setListing] = useState<'pending' | 'settled'>('pending')
  const [childrenByPath, setChildrenByPath] = useState<Record<string, TreeEntry[]>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<number | null>(null)
  const [notification, setNotification] = useState<{ id: number; text: string } | null>(null)
  const notificationId = useRef(0)
  const notifyError = useCallback((message: string): void => {
    setError(message)
    setNotification({ id: ++notificationId.current, text: message })
  }, [])
  useEffect(() => {
    if (copied === null) return
    const timer = window.setTimeout(() => { setCopied(null) }, 1200)
    return () => { window.clearTimeout(timer) }
  }, [copied])
  const [generation, setGeneration] = useState(0)
  const [query, setQuery] = useState('')
  const [searchPending, setSearchPending] = useState(false)
  const [searchFilesEntries, setSearchFilesEntries] = useState<ProjectEntry[]>([])
  const [settledSearchQuery, setSettledSearchQuery] = useState('')
  const [searchFilesTruncated, setSearchFilesTruncated] = useState(false)
  const activeFileSearchIdRef = useRef<string | null>(null)
  const fileSearchSeqRef = useRef(0)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const fileSearchRef = useRef<HTMLInputElement | null>(null)
  const [editors, setEditors] = useState<readonly { id: string; label: string }[]>([])

  // Content search state.
  const [contentQuery, setContentQuery] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regex, setRegex] = useState(false)
  const [contentResults, setContentResults] = useState<SearchFileResult[]>([])
  const [contentTotalMatches, setContentTotalMatches] = useState(0)
  const [contentTruncated, setContentTruncated] = useState(false)
  const [contentSearching, setContentSearching] = useState(false)
  const [contentError, setContentError] = useState<string | null>(null)
  const [collapsedSearchFiles, setCollapsedSearchFiles] = useState<ReadonlySet<string>>(new Set())
  const activeSearchIdRef = useRef<string | null>(null)
  const searchSeqRef = useRef(0)

  // Inline CRUD & delete confirmation state.
  const [inlineEdit, setInlineEdit] = useState<FileTreeInlineEdit | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<TreeEntry | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)

  const searching = mode === 'files' && query.trim() !== ''
  const listDirectory = useMemo(() => directoryLister(listDir), [listDir])
  const listingIdentity = useRef({ scopeKey, generation, searching })
  listingIdentity.current = { scopeKey, generation, searching }
  const previousScope = useRef(scopeKey)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (previousScope.current !== scopeKey) {
      previousScope.current = scopeKey
      setRoot([])
      setChildrenByPath({})
      setExpanded(new Set())
      setInlineEdit(null)
      setDeleteTarget(null)
      setContentResults([])
      setContentTotalMatches(0)
      setContentTruncated(false)
      setContentError(null)
      setCollapsedSearchFiles(new Set())
      setSearchFilesEntries([])
      setSettledSearchQuery('')
      setSearchFilesTruncated(false)
      setSearchPending(false)
      if (isRemote && mode === 'search') setMode('files')
      if (activeFileSearchIdRef.current !== null) {
        void cancelSearch?.(activeFileSearchIdRef.current)
        activeFileSearchIdRef.current = null
      }
      if (activeSearchIdRef.current !== null) {
        void cancelSearch?.(activeSearchIdRef.current)
        activeSearchIdRef.current = null
      }
    }
    if (cwd === undefined) {
      setRoot([])
      setChildrenByPath({})
      setError(null)
      setNotification(null)
      setListing('settled')
      return
    }
    setListing('pending')
    let cancelled = false
    void listDirectory(cwd, '', () => cancelled, remoteListSessionId).then((result) => {
      if (cancelled || result === undefined) return
      if (!result.ok) {
        notifyError(result.code === 'workspace/outside' ? t('error.workspaceAccess') : result.message ?? t('error.list'))
        setRoot([])
        setListing('settled')
        return
      }
      setError(null)
      setNotification(null)
      setRoot(toTree('', result.entries ?? []))
      setListing('settled')
    }).catch(() => {
      if (!cancelled) {
        notifyError(t('error.list'))
        setListing('settled')
      }
    })
    return () => { cancelled = true }
  }, [cwd, scopeKey, remoteListSessionId, isRemote, mode, listDirectory, t, generation, notifyError, cancelSearch])

  // Debounced bounded main-process file search with cancellation when `searchFiles` IPC is available.
  useEffect(() => {
    if (effectiveSearchFiles === undefined) return
    const trimmedQuery = query.trim()
    if (cwd === undefined || !searching || trimmedQuery === '') {
      if (activeFileSearchIdRef.current !== null) {
        void cancelSearch?.(activeFileSearchIdRef.current)
        activeFileSearchIdRef.current = null
      }
      setSearchFilesEntries([])
      setSettledSearchQuery('')
      setSearchFilesTruncated(false)
      setSearchPending(false)
      return
    }
    let cancelled = false
    let startedSearchId: string | null = null
    setSearchPending(true)
    const timer = window.setTimeout(() => {
      if (cancelled) return
      const searchId = `files-walk-${++fileSearchSeqRef.current}`
      startedSearchId = searchId
      if (activeFileSearchIdRef.current !== null && activeFileSearchIdRef.current !== searchId) {
        void cancelSearch?.(activeFileSearchIdRef.current)
      }
      activeFileSearchIdRef.current = searchId
      void effectiveSearchFiles(cwd, { query: trimmedQuery, searchId }).then((result) => {
        if (cancelled || activeFileSearchIdRef.current !== searchId) return
        if (result.cancelled) return
        if (!result.ok) {
          const message = result.code === 'workspace/outside'
            ? t('error.workspaceAccess')
            : result.message ?? t('error.list')
          notifyError(message)
          setSearchFilesEntries([])
          setSettledSearchQuery(trimmedQuery)
          setSearchFilesTruncated(false)
          setSearchPending(false)
          return
        }
        setError(null)
        setNotification(null)
        setSearchFilesEntries((result.files ?? []).map(path => ({ kind: 'file' as const, path })))
        setSettledSearchQuery(trimmedQuery)
        setSearchFilesTruncated(result.truncated === true)
        setSearchPending(false)
      }).catch(() => {
        if (cancelled || activeFileSearchIdRef.current !== searchId) return
        notifyError(t('error.list'))
        setSearchFilesEntries([])
        setSettledSearchQuery(trimmedQuery)
        setSearchFilesTruncated(false)
        setSearchPending(false)
      })
    }, FILE_SEARCH_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (startedSearchId !== null) {
        void cancelSearch?.(startedSearchId)
        if (activeFileSearchIdRef.current === startedSearchId) activeFileSearchIdRef.current = null
      }
    }
  }, [cwd, searching, query, generation, effectiveSearchFiles, cancelSearch, t, notifyError])

  // Capped client-side BFS fallback when `searchFiles` IPC is absent.
  // Runs once per search session without mutating `root`, `childrenByPath`, or `expanded`.
  useEffect(() => {
    if (effectiveSearchFiles !== undefined) return
    if (cwd === undefined || !searching) {
      setSearchFilesEntries([])
      setSettledSearchQuery('')
      setSearchFilesTruncated(false)
      setSearchPending(false)
      return
    }
    let cancelled = false
    setSearchPending(true)
    const acc: Record<string, TreeEntry[]> = {}
    const walk = async (): Promise<void> => {
      const pending = ['']
      let visitedDirs = 0
      let collectedFiles = 0
      let truncated = false
      let searchError: string | null = null
      while (pending.length > 0 && !cancelled && !truncated) {
        const remainingDirs = CLIENT_SEARCH_MAX_DIRS - visitedDirs
        if (remainingDirs <= 0) {
          truncated = true
          break
        }
        const batchSize = Math.min(SEARCH_LISTING_CONCURRENCY, remainingDirs)
        const parents = pending.splice(0, batchSize)
        visitedDirs += parents.length
        const batch = await Promise.all(parents.map(async parent => {
          if (cancelled) return undefined
          try {
            const result = await listDirectory(cwd, parent, () => cancelled, remoteListSessionId)
            if (cancelled || result === undefined) return undefined
            if (!result.ok) {
              searchError ??= result.code === 'workspace/outside' ? t('error.workspaceAccess') : result.message ?? t('error.list')
              return undefined
            }
            return { parent, entries: toTree(parent, result.entries ?? []) }
          } catch {
            if (!cancelled) searchError ??= t('error.list')
            return undefined
          }
        }))
        if (cancelled) return
        for (const result of batch) {
          if (result === undefined) continue
          const keptEntries: TreeEntry[] = []
          for (const entry of result.entries) {
            if (entry.kind === 'directory') {
              keptEntries.push(entry)
              pending.push(entry.path)
            } else {
              if (collectedFiles >= CLIENT_SEARCH_MAX_FILES) {
                truncated = true
                break
              }
              collectedFiles += 1
              keptEntries.push(entry)
            }
          }
          acc[result.parent] = keptEntries
          if (truncated) break
        }
      }
      if (cancelled) return
      setError(searchError)
      if (searchError !== null) notifyError(searchError)
      else setNotification(null)
      setSearchFilesEntries(collectFiles(acc[''] ?? [], acc))
      setSearchFilesTruncated(truncated)
      setListing('settled')
      setSearchPending(false)
    }
    void walk()
    return () => { cancelled = true }
  }, [cwd, scopeKey, remoteListSessionId, listDirectory, searching, generation, effectiveSearchFiles, t, notifyError])

  // Debounced workspace content search with cancellation of superseded runs.
  useEffect(() => {
    if (mode !== 'search' || cwd === undefined || effectiveSearchContent === undefined) {
      if (activeSearchIdRef.current !== null) {
        void cancelSearch?.(activeSearchIdRef.current)
        activeSearchIdRef.current = null
      }
      setContentSearching(false)
      return
    }
    if (contentQuery.trim() === '') {
      if (activeSearchIdRef.current !== null) {
        void cancelSearch?.(activeSearchIdRef.current)
        activeSearchIdRef.current = null
      }
      setContentResults([])
      setContentTotalMatches(0)
      setContentTruncated(false)
      setContentError(null)
      setContentSearching(false)
      return
    }

    let cancelled = false
    let startedSearchId: string | null = null
    setContentSearching(true)
    setContentError(null)

    const timer = window.setTimeout(() => {
      if (cancelled) return
      const searchId = `files-search-${++searchSeqRef.current}`
      startedSearchId = searchId
      if (activeSearchIdRef.current !== null && activeSearchIdRef.current !== searchId) {
        void cancelSearch?.(activeSearchIdRef.current)
      }
      activeSearchIdRef.current = searchId
      void effectiveSearchContent(cwd, {
        query: contentQuery,
        caseSensitive: matchCase,
        wholeWord,
        regex,
        searchId,
      }).then((res) => {
        if (cancelled || activeSearchIdRef.current !== searchId) return
        if (res.cancelled) return
        if (!res.ok) {
          setContentResults([])
          setContentTotalMatches(0)
          setContentTruncated(false)
          setContentError(res.code === 'workspace/outside' ? t('error.workspaceAccess') : res.message ?? t('search.error'))
          setContentSearching(false)
          return
        }
        setContentResults(res.results ?? [])
        setContentTotalMatches(res.totalMatches ?? 0)
        setContentTruncated(res.truncated === true)
        setContentError(null)
        setCollapsedSearchFiles(new Set())
        setContentSearching(false)
      }).catch(() => {
        if (cancelled || activeSearchIdRef.current !== searchId) return
        setContentResults([])
        setContentTotalMatches(0)
        setContentTruncated(false)
        setContentError(t('search.error'))
        setContentSearching(false)
      })
    }, CONTENT_SEARCH_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (startedSearchId !== null) {
        void cancelSearch?.(startedSearchId)
        if (activeSearchIdRef.current === startedSearchId) activeSearchIdRef.current = null
      }
    }
  }, [mode, cwd, contentQuery, matchCase, wholeWord, regex, generation, effectiveSearchContent, cancelSearch, t])

  useEffect(() => {
    if (effectiveListEditors === undefined) {
      setEditors([])
      return
    }
    let cancelled = false
    void effectiveListEditors().then((listed) => {
      if (!cancelled) setEditors(listed)
    })
    return () => { cancelled = true }
  }, [effectiveListEditors])

  const refreshDirectory = useCallback(async (parentPath: string): Promise<void> => {
    if (cwd === undefined) return
    try {
      const result = await listDirectory(cwd, parentPath, () => !mounted.current, remoteListSessionId)
      if (!mounted.current || result === undefined) return
      if (!result.ok) {
        notifyError(result.code === 'workspace/outside' ? t('error.workspaceAccess') : result.message ?? t('error.list'))
        return
      }
      const nextEntries = toTree(parentPath, result.entries ?? [])
      if (parentPath === '') {
        setRoot(nextEntries)
      } else {
        setChildrenByPath(current => ({ ...current, [parentPath]: nextEntries }))
      }
    } catch {
      if (mounted.current) notifyError(t('error.list'))
    }
  }, [cwd, remoteListSessionId, listDirectory, notifyError, t])

  const onToggle = (path: string): void => {
    if (expanded.has(path)) {
      const next = new Set(expanded)
      next.delete(path)
      setExpanded(next)
      return
    }
    setExpanded(new Set(expanded).add(path))
    if (childrenByPath[path] !== undefined) return
    /* v8 ignore next -- the tree unmounts when cwd is missing. */
    if (cwd === undefined) return
    const request = { scopeKey, generation, searching }
    const current = (): boolean => mounted.current && request.scopeKey === listingIdentity.current.scopeKey
      && request.generation === listingIdentity.current.generation
      && request.searching === listingIdentity.current.searching
    void listDirectory(cwd, path, () => !current(), remoteListSessionId).then((result) => {
      if (!current() || result === undefined) return
      if (!result.ok) {
        notifyError(result.code === 'workspace/outside' ? t('error.workspaceAccess') : result.message ?? t('error.list'))
        return
      }
      setChildrenByPath(current => ({ ...current, [path]: toTree(path, result.entries ?? []) }))
    }).catch(() => { if (current()) notifyError(t('error.list')) })
  }

  const copyPath = (value: string): void => {
    void writeClipboard(value).then((ok) => {
      if (!ok) return
      setCopied(++notificationId.current)
    })
  }

  const openFileInWorkspace = async (relativePath: string, line?: number): Promise<void> => {
    try {
      if (line === undefined) await openFile(relativePath)
      else await openFile(relativePath, line)
    }
    catch (_error: unknown) {
      notifyError(t('error.open'))
    }
  }

  const startCreate = (kind: 'create-file' | 'create-dir', parentPath: string): void => {
    if (cwd === undefined) return
    setMode('files')
    if (query !== '') setQuery('')
    if (parentPath !== '') {
      setExpanded(current => new Set(current).add(parentPath))
      if (childrenByPath[parentPath] === undefined) {
        void refreshDirectory(parentPath)
      }
    }
    setInlineEdit({ kind, parentPath, initialValue: '', error: null })
  }

  const startRename = (entry: TreeEntry): void => {
    if (cwd === undefined) return
    setInlineEdit({
      kind: 'rename',
      parentPath: parentDirOf(entry.path),
      targetPath: entry.path,
      initialValue: entry.name,
      error: null,
    })
  }

  const commitInlineEdit = async (rawName: string): Promise<void> => {
    const active = inlineEdit
    if (active === null || cwd === undefined) {
      setInlineEdit(null)
      return
    }
    const trimmed = rawName.trim()
    if (trimmed === '') {
      setInlineEdit(null)
      return
    }
    if (!isValidEntryName(trimmed)) {
      setInlineEdit({ ...active, initialValue: trimmed, error: t('crud.invalidName') })
      return
    }
    if (active.kind === 'create-file') {
      if (effectiveCreateFile === undefined) { setInlineEdit(null); return }
      const target = joinRel(active.parentPath, trimmed)
      const res = await effectiveCreateFile(cwd, target)
      if (!res.ok) {
        notifyError(res.message ?? t('crud.errorCreateFile'))
        setInlineEdit(null)
        return
      }
      setInlineEdit(null)
      await refreshDirectory(active.parentPath)
      void openFileInWorkspace(res.path ?? target)
      return
    }
    if (active.kind === 'create-dir') {
      if (effectiveCreateDir === undefined) { setInlineEdit(null); return }
      const target = joinRel(active.parentPath, trimmed)
      const res = await effectiveCreateDir(cwd, target)
      if (!res.ok) {
        notifyError(res.message ?? t('crud.errorCreateFolder'))
        setInlineEdit(null)
        return
      }
      setInlineEdit(null)
      await refreshDirectory(active.parentPath)
      setExpanded(current => new Set(current).add(res.path ?? target))
      return
    }
    // Rename
    if (trimmed === active.initialValue || active.targetPath === undefined) {
      setInlineEdit(null)
      return
    }
    if (effectiveRenamePath === undefined) { setInlineEdit(null); return }
    const oldPath = active.targetPath
    const nextPath = joinRel(active.parentPath, trimmed)
    const res = await effectiveRenamePath(cwd, oldPath, nextPath)
    if (!res.ok) {
      notifyError(res.message ?? t('crud.errorRename'))
      setInlineEdit(null)
      return
    }
    const finalPath = res.path ?? nextPath
    setInlineEdit(null)
    setExpanded((current) => {
      const next = new Set<string>()
      for (const item of current) next.add(remapPathKey(item, oldPath, finalPath))
      return next
    })
    setChildrenByPath((current) => {
      const next: Record<string, TreeEntry[]> = {}
      for (const [key, entries] of Object.entries(current)) {
        const mappedKey = remapPathKey(key, oldPath, finalPath)
        next[mappedKey] = entries.map(entry => ({
          ...entry,
          path: remapPathKey(entry.path, oldPath, finalPath),
        }))
      }
      return next
    })
    await refreshDirectory(active.parentPath)
    onPathRenamed?.(oldPath, finalPath)
  }

  const confirmDeleteToTrash = async (): Promise<void> => {
    const target = deleteTarget
    if (target === null || cwd === undefined || effectiveDeleteToTrash === undefined) return
    setDeleteBusy(true)
    try {
      const res = await effectiveDeleteToTrash(cwd, target.path)
      if (!res.ok) {
        setDeleteBusy(false)
        notifyError(res.message ?? t('crud.errorDelete'))
        return
      }
      setDeleteTarget(null)
      setDeleteBusy(false)
      setExpanded((current) => {
        const next = new Set<string>()
        for (const item of current) {
          if (item !== target.path && !item.startsWith(`${target.path}/`)) next.add(item)
        }
        return next
      })
      setChildrenByPath((current) => {
        const next: Record<string, TreeEntry[]> = {}
        for (const [key, entries] of Object.entries(current)) {
          if (key === target.path || key.startsWith(`${target.path}/`)) continue
          next[key] = entries
        }
        return next
      })
      await refreshDirectory(parentDirOf(target.path))
      onPathDeleted?.(target.path)
    } catch {
      setDeleteBusy(false)
      notifyError(t('crud.errorDelete'))
    }
  }

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setQuery('')
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'Enter') return
    const first = bodyRef.current?.querySelector<HTMLButtonElement>('[data-picker-result]:enabled')
    if (!first) return
    event.preventDefault()
    if (event.key === 'Enter') first.click()
    else first.focus()
  }

  const onPickerKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.nativeEvent.isComposing) return
    const row = event.currentTarget
    if (event.key === 'Escape' || (event.key === 'ArrowUp' && row.previousElementSibling === null)) {
      event.preventDefault()
      event.stopPropagation()
      fileSearchRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const next = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling
    if (next instanceof HTMLButtonElement) next.focus()
  }

  const onContentSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    setContentQuery('')
  }

  const toggleSearchFileGroup = (filePath: string): void => {
    setCollapsedSearchFiles((current) => {
      const next = new Set(current)
      if (next.has(filePath)) next.delete(filePath)
      else next.add(filePath)
      return next
    })
  }

  const pickerMatches = useMemo(() => searching
    ? getProjectFilePickerMatches(searchFilesEntries, query)
    : [], [searchFilesEntries, query, searching])
  const previousPickerMatches = useMemo(() => searching && searchPending && settledSearchQuery !== ''
    ? getProjectFilePickerMatches(searchFilesEntries, settledSearchQuery)
    : [], [searchFilesEntries, settledSearchQuery, searchPending, searching])
  const displayedPickerMatches = pickerMatches.length > 0
    ? pickerMatches
    : (searchPending ? previousPickerMatches : pickerMatches)
  const showPendingBanner = searching && searchPending && displayedPickerMatches.length === 0
  const reload = (): void => {
    if (!searching) {
      setChildrenByPath({})
      setExpanded(new Set())
    }
    setGeneration(value => value + 1)
  }

  const canSearchContent = effectiveSearchContent !== undefined
  const canCreateFile = effectiveCreateFile !== undefined && cwd !== undefined
  const canCreateDir = effectiveCreateDir !== undefined && cwd !== undefined
  const searchSummaryText = t('search.resultsSummary')
    .replace('{matches}', String(contentTotalMatches))
    .replace('{files}', String(contentResults.length))

  return (
    <div className={css.root} data-files-panel>
      <div className={css.toolbar}>
        {canSearchContent ? (
          <div className={css.modeToggle} data-files-mode-toggle>
            <button
              type="button"
              className={clsx(css.modeButton, mode === 'files' && css.modeButtonActive)}
              aria-pressed={mode === 'files'}
              onClick={() => { setMode('files') }}
            >
              {t('mode.files')}
            </button>
            <button
              type="button"
              className={clsx(css.modeButton, mode === 'search' && css.modeButtonActive)}
              aria-pressed={mode === 'search'}
              onClick={() => { setMode('search') }}
            >
              {t('mode.search')}
            </button>
          </div>
        ) : (
          <Input
            className={css.search}
            value={query}
            placeholder={t('search')}
            aria-label={t('search')}
            onChange={(event) => { setQuery(event.target.value) }}
            ref={fileSearchRef}
            onKeyDown={onSearchKey}
          />
        )}
        <div className={css.toolbarActions}>
          {copied !== null && <span className={css.copied} role="status">{t('copied')}</span>}
          {mode === 'files' && canCreateFile && (
            <Tooltip label={t('crud.newFile')} side="bottom">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={css.refresh}
                aria-label={t('crud.newFile')}
                onClick={() => { startCreate('create-file', '') }}
              >
                <IconPlusOutline16 size={14} />
              </Button>
            </Tooltip>
          )}
          {mode === 'files' && canCreateDir && (
            <Tooltip label={t('crud.newFolder')} side="bottom">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={css.refresh}
                aria-label={t('crud.newFolder')}
                onClick={() => { startCreate('create-dir', '') }}
              >
                <IconProjectAddOutline16 size={14} />
              </Button>
            </Tooltip>
          )}
          <Tooltip label={t('refresh')} side="bottom">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              className={css.refresh}
              aria-label={t('refresh')}
              loading={listing === 'pending' || searchPending || contentSearching}
              onClick={reload}
            >
              <IconRefreshOutline16 size={14} />
            </Button>
          </Tooltip>
        </div>
      </div>

      {canSearchContent && mode === 'files' && (
        <div className={css.searchBar}>
          <div className={css.searchInputRow}>
            <Input
              className={css.search}
              value={query}
              placeholder={t('search')}
              aria-label={t('search')}
              onChange={(event) => { setQuery(event.target.value) }}
              ref={fileSearchRef}
              onKeyDown={onSearchKey}
            />
          </div>
        </div>
      )}

      {canSearchContent && mode === 'search' && (
        <div className={css.searchBar} data-files-content-search>
          <div className={css.searchInputRow}>
            <Input
              className={css.search}
              value={contentQuery}
              placeholder={t('search.contentPlaceholder')}
              aria-label={t('search.contentPlaceholder')}
              onChange={(event) => { setContentQuery(event.target.value) }}
              onKeyDown={onContentSearchKey}
            />
            <div className={css.searchFlags}>
              <Tooltip label={t('search.matchCase')} side="bottom">
                <button
                  type="button"
                  className={clsx(css.flagButton, matchCase && css.flagButtonActive)}
                  aria-label={t('search.matchCase')}
                  aria-pressed={matchCase}
                  onClick={() => { setMatchCase(value => !value) }}
                >
                  Aa
                </button>
              </Tooltip>
              <Tooltip label={t('search.wholeWord')} side="bottom">
                <button
                  type="button"
                  className={clsx(css.flagButton, wholeWord && css.flagButtonActive)}
                  aria-label={t('search.wholeWord')}
                  aria-pressed={wholeWord}
                  onClick={() => { setWholeWord(value => !value) }}
                >
                  ab
                </button>
              </Tooltip>
              <Tooltip label={t('search.regex')} side="bottom">
                <button
                  type="button"
                  className={clsx(css.flagButton, regex && css.flagButtonActive)}
                  aria-label={t('search.regex')}
                  aria-pressed={regex}
                  onClick={() => { setRegex(value => !value) }}
                >
                  .*
                </button>
              </Tooltip>
            </div>
          </div>
          <div
            className={css.searchMeta}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-files-search-status=""
          >
            {contentQuery.trim() !== '' && !contentSearching && contentError === null ? (
              <span className={css.searchSummary}>
                {contentTotalMatches > 0 ? searchSummaryText : t('search.noResults')}
                {contentTruncated ? ` · ${t('search.truncated')}` : ''}
              </span>
            ) : null}
          </div>
        </div>
      )}

      <div ref={bodyRef} className={css.body} aria-busy={(searching && searchPending) || contentSearching || undefined}>
        {mode === 'search' ? (
          cwd === undefined ? (
            <p className={css.message}>{t('empty.cwd')}</p>
          ) : contentQuery.trim() === '' ? (
            <p className={css.message}>{t('search.contentPlaceholder')}</p>
          ) : contentSearching ? (
            <p className={css.message}>{t('search.pending')}</p>
          ) : contentError !== null ? (
            <p className={css.message} role="alert">{contentError}</p>
          ) : contentResults.length === 0 ? (
            <p className={css.message}>{t('search.noResults')}</p>
          ) : (
            <div className={css.searchGroups} data-files-search-results>
              {contentResults.map((group) => {
                const collapsed = collapsedSearchFiles.has(group.path)
                return (
                  <div key={group.path} className={css.searchGroup}>
                    <button
                      type="button"
                      className={css.searchGroupHeader}
                      aria-expanded={!collapsed}
                      onClick={() => { toggleSearchFileGroup(group.path) }}
                    >
                      <span className={css.searchGroupTitle}>
                        <IconChevronRightOutline14
                          size={12}
                          className={clsx(css.searchChevron, !collapsed && css.searchChevronOpen)}
                        />
                        <span className={css.searchGroupPath}>{group.path}</span>
                      </span>
                      <span className={css.searchGroupCount}>{group.matches.length}</span>
                    </button>
                    {!collapsed && (
                      <div className={css.searchMatchList}>
                        {group.matches.map((match, index) => (
                          <button
                            key={`${group.path}:${match.line}:${match.column}:${index}`}
                            type="button"
                            className={css.searchMatchRow}
                            onClick={() => { void openFileInWorkspace(group.path, match.line) }}
                          >
                            <span className={css.searchLineNumber}>{match.line}</span>
                            <span className={css.searchSnippet}>{renderHighlightedSnippet(match)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        ) : (
          <>
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-files-search-status=""
            >
              {showPendingBanner ? <p className={css.message}>{t('search.pending')}</p> : null}
              {searching && !showPendingBanner && searchFilesTruncated ? (
                <p className={css.searchTruncated} data-files-search-truncated="">{t('search.truncated')}</p>
              ) : null}
              {searching && !showPendingBanner && displayedPickerMatches.length === 0 && error === null ? (
                <p className={css.message} data-files-search-empty="">{t('search.empty')}</p>
              ) : null}
            </div>
            {cwd === undefined ? (
              <p className={css.message}>{t('empty.cwd')}</p>
            ) : listing === 'pending' && root.length === 0 ? (
              null
            ) : root.length === 0 && inlineEdit === null ? (
              error === null ? <p className={css.message}>{t('empty.dir')}</p> : null
            ) : (
              searching ? (
                showPendingBanner || displayedPickerMatches.length === 0 ? null : (
                  <div
                    className={clsx(css.picker, searchPending && css.pickerPending)}
                    data-files-search-pending={searchPending ? 'true' : undefined}
                  >
                    {displayedPickerMatches.map(match => (
                      <button
                        key={match.path}
                        type="button"
                        className={css.pickerRow}
                        data-picker-result=""
                        disabled={searchPending}
                        onKeyDown={onPickerKey}
                        onClick={() => { void openFileInWorkspace(match.path) }}
                      >
                        <span className={css.pickerName}>{match.name}</span>
                        <span className={css.pickerPath}>{match.path}</span>
                      </button>
                    ))}
                  </div>
                )
              ) : (
                <FileTree
                  scrollElementRef={bodyRef}
                  treeLabel={t('tree.label')}
                  entries={root}
                  childrenByPath={childrenByPath}
                  expanded={expanded}
                  query={query}
                  onToggle={onToggle}
                  onOpenFile={(relativePath) => { void openFileInWorkspace(relativePath) }}
                  onMention={sessionId === undefined ? undefined : (path) => {
                    mentionFile(sessionId, path)
                  }}
                  onCopyRelative={(path) => { copyPath(path) }}
                  onCopyAbsolute={(path) => { copyPath(cwd === '' ? path : absoluteOf(cwd, path)) }}
                  onCopyMention={(path) => { copyPath(serializeComposerFileLink(path)) }}
                  mentionLabel={sessionId === undefined ? undefined : t('mention')}
                  copyMentionLabel={t('copy.mention')}
                  copyRelativeLabel={t('copy.relative')}
                  copyAbsoluteLabel={t('copy.absolute')}
                  onShowInFolder={effectiveShowItemInFolder === undefined ? undefined : (path) => {
                    void effectiveShowItemInFolder(cwd, path)
                  }}
                  onOpenInEditor={effectiveOpenInEditor === undefined ? undefined : (editor, path) => {
                    void effectiveOpenInEditor({ editor, cwd, relativePath: path })
                  }}
                  onOpenWithSystemDefault={effectiveOpenWithSystemDefault === undefined ? undefined : (path) => {
                    void effectiveOpenWithSystemDefault(cwd, path)
                  }}
                  editors={editors}
                  showInFolderLabel={t('open.folder')}
                  openWithSystemDefaultLabel={t('open.system')}
                  onNewFile={effectiveCreateFile === undefined ? undefined : (parentPath) => { startCreate('create-file', parentPath) }}
                  onNewFolder={effectiveCreateDir === undefined ? undefined : (parentPath) => { startCreate('create-dir', parentPath) }}
                  onRename={effectiveRenamePath === undefined ? undefined : startRename}
                  onDeleteToTrash={effectiveDeleteToTrash === undefined ? undefined : (entry) => { setDeleteTarget(entry) }}
                  newFileLabel={t('crud.newFile')}
                  newFolderLabel={t('crud.newFolder')}
                  renameLabel={t('crud.rename')}
                  deleteToTrashLabel={t('crud.deleteToTrash')}
                  inlineEdit={inlineEdit}
                  inlineNamePlaceholder={t('crud.namePlaceholder')}
                  onCommitInlineEdit={(name) => { void commitInlineEdit(name) }}
                  onCancelInlineEdit={() => { setInlineEdit(null) }}
                />
              )
            )}
          </>
        )}
      </div>

      <Modal
        open={deleteTarget !== null}
        onClose={() => { if (!deleteBusy) setDeleteTarget(null) }}
        title={t('crud.deleteTitle')}
        description={t('crud.deleteBody')}
        closeLabel={t('crud.cancel')}
        footer={
          <>
            <Button variant="ghost" disabled={deleteBusy} onClick={() => { setDeleteTarget(null) }}>
              {t('crud.cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={deleteBusy}
              loading={deleteBusy}
              onClick={() => { void confirmDeleteToTrash() }}
            >
              {t('crud.deleteConfirm')}
            </Button>
          </>
        }
      >
        <p className={css.deleteTargetPath}>{deleteTarget?.path}</p>
      </Modal>

      {notification !== null && <Toast key={notification.id} text={notification.text}
        tone="error" holdMs={null} dismissLabel={t('unsaved.close')}
        actions={[{ label: t('refresh'), onClick: reload }]}
        onDone={() => { setNotification(null) }} />}
    </div>
  )
}
