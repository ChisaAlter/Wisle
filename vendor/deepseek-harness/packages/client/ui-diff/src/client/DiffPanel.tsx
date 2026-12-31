import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import {
  Button, DEFAULT_PROGRESSIVE_CHUNK_LINES, DisclosureRow, IconCodeOutline16, IconCompareSplitOutlineRegular,
  IconEllipsisOutline16, IconNowrapFillRegular, IconRefreshOutline16, IconWrapFillRegular, languageForPath,
  Menu, Modal, ReviewDiff, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ReviewHunk, ReviewLineCommentTarget, ReviewNote } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { buildSingleHunkPatch, formatDiffLineComment } from './hunk-patch.ts'
import { NS } from './locales.ts'
import {
  buildFileViews, buildVisibleRows, canPatchSingleHunk, indexFilesByPath,
  listNavigableHunks, needsSingleFileFetch, PANEL_RENDER_BUDGET, reconcileDiffCursor, resolveRowFile,
  shouldCollapseInitialFiles, stepFileCursor, stepHunkCursor, type DiffCursor, type FileView, type VisibleDiffRow,
} from './panel-model.ts'
import {
  isStaged, isUnstaged, type DiffBranchRef, type DiffCommandAction, type DiffFile, type DiffShellInjected,
  type GitDiffOptions, type GitStatusEntry,
} from './shell.ts'
import css from './DiffPanel.module.css'

export type DiffPanelProps =
  & Pick<PropsRuntime<'surfaces.diff'>, 'sessionId' | 'useSessions'>
  & PropsLocale<typeof NS>
  & InjectFace<DiffShellInjected>
  & { openFile: (relativePath: string) => void | Promise<void> }

/** The git probes plus the session-bound workspace path opener. */
export interface DiffPanelInjected extends DiffShellInjected {
  openFile: (relativePath: string) => void | Promise<void>
}

type PendingFileAction = 'stage' | 'unstage' | 'discard' | 'stage-hunk' | 'unstage-hunk'

const MAX_CACHED_SECTION_FILES = 24

function pruneClosedSectionFiles(
  previous: Readonly<Record<string, DiffFile>>,
  openKeys: ReadonlySet<string>,
): Readonly<Record<string, DiffFile>> {
  const entries = Object.entries(previous)
  if (entries.length <= MAX_CACHED_SECTION_FILES) return previous
  let toDrop = entries.length - MAX_CACHED_SECTION_FILES
  const next: Record<string, DiffFile> = {}
  for (const [entryKey, entryFile] of entries) {
    if (toDrop > 0 && !openKeys.has(entryKey)) {
      toDrop -= 1
      continue
    }
    next[entryKey] = entryFile
  }
  return next
}

function setBoundedSectionFile(
  previous: Readonly<Record<string, DiffFile>>,
  key: string,
  file: DiffFile,
  openKeys: ReadonlySet<string>,
): Readonly<Record<string, DiffFile>> {
  const filtered = Object.entries(previous).filter(([entryKey]) => entryKey !== key)
  const capacity = Math.max(0, MAX_CACHED_SECTION_FILES - 1)
  let toDrop = filtered.length - capacity
  const next: Record<string, DiffFile> = {}
  for (const [entryKey, entryFile] of filtered) {
    if (toDrop > 0 && !openKeys.has(entryKey)) {
      toDrop -= 1
      continue
    }
    next[entryKey] = entryFile
  }
  next[key] = file
  return next
}

const singleHunkPatchCache = new WeakMap<DiffFile, WeakMap<object, string | null>>()

function cachedSingleHunkPatch(
  file: DiffFile,
  targetHunk: Parameters<typeof buildSingleHunkPatch>[1],
): string | null {
  let perFile = singleHunkPatchCache.get(file)
  if (perFile === undefined) {
    perFile = new WeakMap<object, string | null>()
    singleHunkPatchCache.set(file, perFile)
  }
  const cached = perFile.get(targetHunk)
  if (cached !== undefined) return cached
  const patch = buildSingleHunkPatch(file, targetHunk)
  perFile.set(targetHunk, patch)
  return patch
}

const DIFF_HINT_ITEMS = [
  { keys: 'j / k', labelKey: 'hint.hunk' },
  { keys: '[ / ]', labelKey: 'hint.file' },
  { keys: 's', labelKey: 'hint.stage' },
  { keys: 'v', labelKey: 'hint.split' },
] as const

/**
 * Prefer origin HEAD, then main/master, then the first local branch.
 * @param branches - listed refs.
 * @param defaultRef - `refs/remotes/origin/HEAD` short name when present.
 */
export function pickBranchBase(branches: readonly DiffBranchRef[], defaultRef: string | null | undefined): string {
  if (typeof defaultRef === 'string' && defaultRef.length > 0) return defaultRef
  const marked = branches.find(branch => branch.isDefault)
  if (marked !== undefined) return marked.name
  const main = branches.find(branch => branch.name === 'main' || branch.name === 'master' || branch.name.endsWith('/main'))
  if (main !== undefined) return main.name
  const local = branches.find(branch => branch.isRemote !== true)
  return local?.name ?? 'main'
}

/**
 * Workspace diff body of the right Sidebar. Not a git repository shows the
 * Diff disabled reason.
 * @param props - session seats, git IPC, openFile, and copy.
 * @returns the diff panel.
 */
export function DiffPanel({
  sessionId,
  useSessions,
  openFile,
  gitStatus,
  gitDiff,
  gitStatusEntries,
  gitStage,
  gitUnstage,
  gitDiscard,
  gitBranchList,
  gitStagePatch,
  gitUnstagePatch,
  appendComposerText,
  registerDiffCommands,
  t,
}: DiffPanelProps): ReactNode {
  const resolvedSessionId = useSessions((state) => {
    return sessionId ?? Object.values(state.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
  })
  const cwd = useSessions((state) => {
    const next = resolvedSessionId === undefined ? undefined : sessionWorkingDirectory(state.byId[resolvedSessionId])
    return next ? next : undefined
  })
  const [available, setAvailable] = useState(false)
  const [files, setFiles] = useState<DiffFile[]>([])
  const [sectionFiles, setSectionFiles] = useState<Readonly<Record<string, DiffFile>>>({})
  const [loadingKeys, setLoadingKeys] = useState<ReadonlySet<string>>(new Set())
  const [entries, setEntries] = useState<GitStatusEntry[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notification, setNotification] = useState<{ id: number; text: string; retry: () => void } | null>(null)
  const notificationId = useRef(0)
  const [loading, setLoading] = useState(cwd !== undefined)
  const [branchLoading, setBranchLoading] = useState(false)
  const [pendingOps, setPendingOps] = useState<Readonly<Record<string, PendingFileAction>>>({})
  const [pendingHunkKey, setPendingHunkKey] = useState<string | null>(null)
  const inFlightOps = useRef(new Set<string>())
  const activeLoadIdRef = useRef(0)
  const attemptedKeysRef = useRef(new Set<string>())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const notifyError = useCallback((text: string, retry: () => void): void => {
    setNotification({ id: ++notificationId.current, text, retry })
  }, [])
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(new Set())
  const openKeysRef = useRef(openKeys)
  openKeysRef.current = openKeys
  const cachedSectionKeysRef = useRef<string[]>([])
  useEffect(() => {
    const currentKeys = new Set(Object.keys(sectionFiles))
    const loadId = activeLoadIdRef.current
    for (const previousKey of cachedSectionKeysRef.current) {
      if (!currentKeys.has(previousKey)) attemptedKeysRef.current.delete(`${loadId}:${previousKey}`)
    }
    cachedSectionKeysRef.current = [...currentKeys]
  }, [sectionFiles])
  const [discardPath, setDiscardPath] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [split, setSplit] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [scope, setScope] = useState<'worktree' | 'branch'>('worktree')
  const [baseRef, setBaseRef] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [fileMenuKey, setFileMenuKey] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [branches, setBranches] = useState<DiffBranchRef[]>([])
  const [activeCursor, setActiveCursor] = useState<DiffCursor | null>(null)
  const [scrollTick, setScrollTick] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const fileMenuAnchor = useRef<HTMLButtonElement | null>(null)

  const reload = useCallback(() => { setGeneration(n => n + 1) }, [])

  useEffect(() => {
    const onFocus = (): void => { reload() }
    window.addEventListener('focus', onFocus)
    return () => { window.removeEventListener('focus', onFocus) }
  }, [reload])

  useEffect(() => {
    const loadId = ++activeLoadIdRef.current
    attemptedKeysRef.current.clear()
    setSectionFiles({})
    setLoadingKeys(new Set())
    if (cwd === undefined) {
      setAvailable(false)
      setFiles([])
      setEntries(null)
      setTruncated(false)
      setOpenKeys(new Set())
      setError(null)
      setNotification(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    const options = scope === 'branch' && baseRef !== null ? { baseRef } : undefined
    const porcelainProbe = scope === 'worktree' ? gitStatusEntries(cwd) : Promise.resolve(null)
    void Promise.all([gitStatus(cwd), gitDiff(cwd, options), porcelainProbe]).then(([status, diff, porcelain]) => {
      if (cancelled || activeLoadIdRef.current !== loadId) return
      if (status === null) {
        setAvailable(false)
        setFiles([])
        setEntries(null)
        setTruncated(false)
        setOpenKeys(new Set())
        setError(null)
        setNotification(null)
        return
      }
      if (diff === null) {
        setAvailable(true)
        setFiles([])
        setEntries(null)
        setTruncated(false)
        setOpenKeys(new Set())
        setError(t('error.load'))
        notifyError(t('error.load'), reload)
        return
      }
      const porcelainEntries = porcelain?.ok === true ? porcelain.entries ?? [] : null
      const nextStaged = porcelainEntries?.filter(entry => isStaged(entry.xy)) ?? []
      const nextUnstaged = porcelainEntries?.filter(entry => isUnstaged(entry.xy)) ?? []
      const initialRows = buildVisibleRows(scope, porcelainEntries, nextStaged, nextUnstaged, diff.files)
      const rowCount = porcelainEntries !== null ? Math.max(diff.files.length, initialRows.length) : diff.files.length
      setAvailable(true)
      setFiles(diff.files)
      setTruncated(diff.truncated === true)
      setEntries(porcelainEntries)
      setOpenKeys(shouldCollapseInitialFiles(rowCount, diff.files) ? new Set() : new Set(initialRows.map(row => row.key)))
      setError(null)
      setNotification(null)
    }).catch(() => {
      if (!cancelled && activeLoadIdRef.current === loadId) {
        setError(t('error.load'))
        notifyError(t('error.load'), reload)
      }
    }).finally(() => {
      if (!cancelled && activeLoadIdRef.current === loadId) setLoading(false)
    })
    return () => { cancelled = true }
  }, [cwd, gitStatus, gitDiff, gitStatusEntries, t, generation, scope, baseRef, notifyError, reload])

  const staged = useMemo(() => entries?.filter(entry => isStaged(entry.xy)) ?? [], [entries])
  const unstaged = useMemo(() => entries?.filter(entry => isUnstaged(entry.xy)) ?? [], [entries])
  const initialFilesByPath = useMemo(() => indexFilesByPath(files), [files])
  const visibleRows = useMemo(
    () => buildVisibleRows(scope, entries, staged, unstaged, files),
    [scope, entries, staged, unstaged, files],
  )

  useEffect(() => {
    if (loading || !available || cwd === undefined) return
    const loadId = activeLoadIdRef.current
    const pendingRows: VisibleDiffRow[] = []
    for (const row of visibleRows) {
      if (!openKeys.has(row.key)) continue
      const attemptToken = `${loadId}:${row.key}`
      if (attemptedKeysRef.current.has(attemptToken)) continue
      const initialFile = initialFilesByPath.get(row.path)
      if (!needsSingleFileFetch(row, initialFile, truncated, files.length, scope)) continue
      attemptedKeysRef.current.add(attemptToken)
      pendingRows.push(row)
    }
    if (pendingRows.length === 0) return

    setLoadingKeys((previous) => {
      const next = new Set(previous)
      for (const row of pendingRows) next.add(row.key)
      return next
    })

    for (const row of pendingRows) {
      const singleOptions: GitDiffOptions = scope === 'branch' && baseRef !== null
        ? { baseRef, path: row.path }
        : row.section === 'staged'
          ? { path: row.path, staged: true }
          : row.section === 'unstaged'
            ? { path: row.path, staged: false }
            : { path: row.path }
      void gitDiff(cwd, singleOptions)
        .then((result) => {
          if (!mountedRef.current || activeLoadIdRef.current !== loadId) return
          const matched = result?.files.find(entry => entry.path === row.path)
          if (matched !== undefined) {
            setSectionFiles(previous => setBoundedSectionFile(previous, row.key, matched, openKeysRef.current))
          }
        })
        .catch(() => {
          // Smooth fallback to initial bulk diff without retry loop when single-file probe rejects.
        })
        .finally(() => {
          if (!mountedRef.current || activeLoadIdRef.current !== loadId) return
          setLoadingKeys((previous) => {
            if (!previous.has(row.key)) return previous
            const next = new Set(previous)
            next.delete(row.key)
            return next
          })
        })
    }
  }, [loading, available, cwd, visibleRows, openKeys, files, initialFilesByPath, truncated, scope, baseRef, gitDiff])

  const toggle = (key: string): void => {
    const next = new Set(openKeys)
    const closing = next.has(key)
    if (closing) next.delete(key)
    else next.add(key)
    openKeysRef.current = next
    setOpenKeys(next)
    setSectionFiles((previous) => {
      if (closing) return pruneClosedSectionFiles(previous, next)
      const touched = previous[key]
      if (touched === undefined) return previous
      const { [key]: _, ...rest } = previous
      return { ...rest, [key]: touched }
    })
  }

  const runOp = async (
    op: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>,
    relativePath: string,
    action: 'stage' | 'unstage' | 'discard',
  ): Promise<void> => {
    /* v8 ignore next -- stage actions are not rendered without a cwd. */
    if (cwd === undefined || inFlightOps.current.has(relativePath)) return
    inFlightOps.current.add(relativePath)
    setPendingOps(previous => ({ ...previous, [relativePath]: action }))
    const retry = (): void => { void runOp(op, relativePath, action) }
    try {
      const result = await op(cwd, relativePath)
      if (!result.ok) {
        notifyError(result.message ?? t('error.load'), retry)
        return
      }
      setNotification(null)
      reload()
    } catch (reason) {
      notifyError(reason instanceof Error ? reason.message : t('error.load'), retry)
    } finally {
      inFlightOps.current.delete(relativePath)
      setPendingOps(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== relativePath)))
    }
  }

  const runHunkOp = async (
    op: (cwd: string, patchText: string) => Promise<{ ok: boolean; message?: string }>,
    relativePath: string,
    patchText: string,
    action: 'stage-hunk' | 'unstage-hunk',
    hunkOpKey: string,
  ): Promise<void> => {
    if (cwd === undefined || inFlightOps.current.has(relativePath)) return
    inFlightOps.current.add(relativePath)
    setPendingOps(previous => ({ ...previous, [relativePath]: action }))
    setPendingHunkKey(hunkOpKey)
    const retry = (): void => { void runHunkOp(op, relativePath, patchText, action, hunkOpKey) }
    try {
      const result = await op(cwd, patchText)
      if (!result.ok) {
        notifyError(result.message ?? t('error.load'), retry)
        return
      }
      setNotification(null)
      reload()
    } catch (reason) {
      notifyError(reason instanceof Error ? reason.message : t('error.load'), retry)
    } finally {
      inFlightOps.current.delete(relativePath)
      setPendingHunkKey(current => (current === hunkOpKey ? null : current))
      setPendingOps(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== relativePath)))
    }
  }

  const openWorkspaceFile = async (path: string): Promise<void> => {
    try { await openFile(path) }
    catch (reason) {
      notifyError(reason instanceof Error ? reason.message : t('error.open'), () => { void openWorkspaceFile(path) })
    }
  }

  const fileViews = useMemo(
    () => buildFileViews(visibleRows, openKeys, files, sectionFiles, initialFilesByPath),
    [visibleRows, openKeys, files, sectionFiles, initialFilesByPath],
  )

  const navigableHunks = useMemo(
    () => listNavigableHunks(visibleRows, fileViews, files, sectionFiles),
    [visibleRows, fileViews, files, sectionFiles],
  )

  useEffect(() => {
    setActiveCursor((current) => {
      const next = reconcileDiffCursor(current, visibleRows, fileViews, files, sectionFiles)
      if (current?.rowKey === next?.rowKey && current?.hunkIndex === next?.hunkIndex) return current
      return next
    })
  }, [visibleRows, fileViews, files, sectionFiles])

  useEffect(() => {
    if (scrollTick === 0 || activeCursor === null) return
    const root = rootRef.current
    if (root === null) return
    const scrollNearest = (element: HTMLElement): void => {
      if (typeof Reflect.get(element, 'scrollIntoView') === 'function') {
        element.scrollIntoView({ block: 'nearest' })
      }
    }
    const activeHunkEl = root.querySelector<HTMLElement>('[data-diff-hunk-active="true"]')
    if (activeHunkEl !== null) {
      scrollNearest(activeHunkEl)
      return
    }
    const rows = root.querySelectorAll<HTMLElement>('[data-diff-row]')
    for (const rowEl of rows) {
      if (rowEl.dataset.diffRow === activeCursor.rowKey) {
        scrollNearest(rowEl)
        return
      }
    }
  }, [scrollTick, activeCursor, openKeys, fileViews])

  const focusTarget = useCallback((next: DiffCursor | null): void => {
    if (next === null) return
    setActiveCursor(next)
    setOpenKeys((previous) => {
      if (previous.has(next.rowKey)) return previous
      const expanded = new Set(previous)
      expanded.add(next.rowKey)
      return expanded
    })
    setScrollTick(tick => tick + 1)
  }, [])

  const navigateHunk = useCallback((direction: 1 | -1): void => {
    const next = stepHunkCursor(activeCursor, direction, visibleRows, navigableHunks)
    focusTarget(next)
  }, [activeCursor, visibleRows, navigableHunks, focusTarget])

  const navigateFile = useCallback((direction: 1 | -1): void => {
    const next = stepFileCursor(activeCursor, direction, visibleRows, fileViews, files, sectionFiles)
    focusTarget(next)
  }, [activeCursor, visibleRows, fileViews, files, sectionFiles, focusTarget])

  const toggleSplitView = useCallback((): void => {
    setSplit(value => !value)
  }, [])

  const toggleStageActiveHunk = useCallback((): void => {
    if (!available || cwd === undefined || activeCursor === null || activeCursor.hunkIndex === null) return
    const row = visibleRows.find(candidate => candidate.key === activeCursor.rowKey)
    if (row === undefined || pendingOps[row.path] !== undefined) return
    const file = resolveRowFile(row.key, row.path, files, sectionFiles)
    const view = fileViews.get(row.key)
    if (file === undefined || view === undefined) return
    const renderedHunk = view.hunks[activeCursor.hunkIndex]
    if (renderedHunk === undefined) return
    const allowed = canPatchSingleHunk({
      scope,
      section: row.section,
      entry: row.entry,
      file,
      view,
      hunkIndex: activeCursor.hunkIndex,
      renderedHunk,
      hasStagePatch: gitStagePatch !== undefined,
      hasUnstagePatch: gitUnstagePatch !== undefined,
      hasSectionFile: sectionFiles[row.key] !== undefined,
    })
    if (!allowed) return
    const patchOp = row.section === 'staged' ? gitUnstagePatch : gitStagePatch
    if (patchOp === undefined) return
    const patchText = buildSingleHunkPatch(file, file.hunks[activeCursor.hunkIndex] ?? renderedHunk)
    if (patchText === null) return
    const action = row.section === 'staged' ? 'unstage-hunk' : 'stage-hunk'
    const hunkOpKey = `${row.key}:${activeCursor.hunkIndex}`
    void runHunkOp(patchOp, row.path, patchText, action, hunkOpKey)
  }, [available, cwd, activeCursor, visibleRows, pendingOps, files, sectionFiles, fileViews, scope, gitStagePatch, gitUnstagePatch])

  const menuRow = fileMenuKey === null ? undefined : visibleRows.find(row => row.key === fileMenuKey)
  const actionsBlocked = menuOpen || menuRow !== undefined || discardPath !== null
  const dispatchCommand = useCallback((action: DiffCommandAction): void => {
    if (actionsBlocked) return
    switch (action) {
      case 'next-hunk': navigateHunk(1); break
      case 'prev-hunk': navigateHunk(-1); break
      case 'next-file': navigateFile(1); break
      case 'prev-file': navigateFile(-1); break
      case 'toggle-stage-hunk': toggleStageActiveHunk(); break
      case 'toggle-split': toggleSplitView(); break
    }
  }, [actionsBlocked, navigateHunk, navigateFile, toggleStageActiveHunk, toggleSplitView])

  const commandHandlerRef = useRef(dispatchCommand)
  commandHandlerRef.current = dispatchCommand

  useEffect(() => {
    const element = rootRef.current
    if (registerDiffCommands === undefined || element === null) return
    return registerDiffCommands(element, (action) => { commandHandlerRef.current(action) })
  }, [registerDiffCommands])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    if (event.nativeEvent.isComposing || event.key === 'Process' || event.key === 'Dead') return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (actionsBlocked) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .xterm') !== null) return

    switch (event.key) {
      case 'j':
        if (event.shiftKey) return
        event.preventDefault()
        navigateHunk(1)
        break
      case 'k':
        if (event.shiftKey) return
        event.preventDefault()
        navigateHunk(-1)
        break
      case ']':
        event.preventDefault()
        navigateFile(1)
        break
      case '[':
        event.preventDefault()
        navigateFile(-1)
        break
      case 's':
        if (event.shiftKey) return
        event.preventDefault()
        toggleStageActiveHunk()
        break
      case 'v':
        if (event.shiftKey) return
        event.preventDefault()
        toggleSplitView()
        break
    }
  }

  const fileNotes = (file: DiffFile, view: FileView): ReviewNote[] => {
    const notes: ReviewNote[] = []
    if (file.status === 'renamed' && file.oldPath !== undefined) {
      notes.push({ text: t('file.renamed', { from: file.oldPath }), attrs: { 'data-diff-note': 'renamed' } })
    }
    if (view.omitted) {
      notes.push({ text: t('file.omitted'), attrs: { 'data-diff-note': 'omitted' } })
      return notes
    }
    if (file.hunks.length === 0) {
      notes.push(file.tooLarge === true
        ? { text: t('file.tooLarge'), attrs: { 'data-diff-note': 'too-large' } }
        : { text: t('file.binary'), attrs: { 'data-diff-note': 'binary' } })
      return notes
    }
    if (view.truncated) {
      notes.push({ text: t('file.truncated', { count: String(PANEL_RENDER_BUDGET) }), attrs: { 'data-diff-note': 'truncated' } })
    }
    return notes
  }

  const hunksFor = (row: VisibleDiffRow): ReactNode => {
    const file = resolveRowFile(row.key, row.path, files, sectionFiles, initialFilesByPath)
    if (file === undefined) {
      if (!loadingKeys.has(row.key)) return null
      return (
        <div className={css.hunks}>
          <p className={css.message} data-diff-note="loading">{t('file.loading')}</p>
        </div>
      )
    }
    const view = fileViews.get(row.key)
    if (view === undefined) return null

    const hasSectionFile = sectionFiles[row.key] !== undefined
    const canOfferHunkSlot = scope === 'worktree'
      && entries !== null
      && row.section !== 'combined'
      && (row.section === 'staged' ? gitUnstagePatch !== undefined : gitStagePatch !== undefined)

    const renderHunkActions = canOfferHunkSlot
      ? (hunk: ReviewHunk, index: number): ReactNode => {
        const allowed = canPatchSingleHunk({
          scope,
          section: row.section,
          entry: row.entry,
          file,
          view,
          hunkIndex: index,
          renderedHunk: hunk,
          hasStagePatch: gitStagePatch !== undefined,
          hasUnstagePatch: gitUnstagePatch !== undefined,
          hasSectionFile,
        })
        if (!allowed) return null
        const patchOp = row.section === 'staged' ? gitUnstagePatch : gitStagePatch
        if (patchOp === undefined) return null
        const patchText = cachedSingleHunkPatch(file, file.hunks[index] ?? hunk)
        if (patchText === null) return null
        const action = row.section === 'staged' ? 'unstage-hunk' : 'stage-hunk'
        const hunkOpKey = `${row.key}:${index}`
        return (
          <button
            type="button"
            className={css.hunkAction}
            data-diff-hunk-action={action}
            aria-busy={pendingHunkKey === hunkOpKey || undefined}
            disabled={pendingOps[row.path] !== undefined}
            onClick={(event) => {
              event.stopPropagation()
              void runHunkOp(patchOp, row.path, patchText, action, hunkOpKey)
            }}
          >
            {t(row.section === 'staged' ? 'hunk.unstage' : 'hunk.stage')}
          </button>
        )
      }
      : undefined

    const handleLineComment = appendComposerText !== undefined && resolvedSessionId !== undefined
      ? (target: ReviewLineCommentTarget): void => {
        appendComposerText(resolvedSessionId, formatDiffLineComment(file.path, target))
      }
      : undefined

    return (
      <div className={css.hunks}>
        {view.omitted
          ? fileNotes(file, view).map((note, index) => <p key={index} className={css.message} {...note.attrs}>{note.text}</p>)
          : (
            <ReviewDiff
              hunks={view.hunks}
              language={languageForPath(file.path)}
              split={split}
              wrap={wrap}
              notes={fileNotes(file, view)}
              skippedNote={t('diff.highlightSkipped')}
              renderHunkActions={renderHunkActions}
              onLineComment={handleLineComment}
              lineCommentLabel={t('line.comment')}
              progressiveChunkLines={DEFAULT_PROGRESSIVE_CHUNK_LINES}
              showMoreLabel={(remaining, nextCount) => t('diff.showMore', { next: String(nextCount), remaining: String(remaining) })}
              expandRemainingLabel={remaining => t('diff.expandRemaining', { remaining: String(remaining) })}
              activeHunkIndex={activeCursor?.rowKey === row.key ? activeCursor.hunkIndex : null}
            />
          )}
      </div>
    )
  }

  const fileActions = (row: VisibleDiffRow) => row.section === 'staged'
    ? [{ id: 'unstage', label: t('unstage'), run: () => { void runOp(gitUnstage, row.path, 'unstage') } }]
    : [
      { id: 'stage', label: t('stage'), run: () => { void runOp(gitStage, row.path, 'stage') } },
      { id: 'discard', label: t('discard'), run: () => { setDiscardPath(row.path) } },
    ]

  const fileRow = (row: VisibleDiffRow): ReactNode => (
    <div
      key={row.key}
      data-diff-row={row.key}
      data-diff-row-active={activeCursor?.rowKey === row.key ? 'true' : undefined}
    >
      <DisclosureRow
        icon={<IconCodeOutline16 size={14} />}
        title={row.path}
        className={css.file}
        rowClassName={css.fileRow}
        contentClassName={css.fileContent}
        titleClassName={css.fileTitle}
        open={openKeys.has(row.key)}
        expandable
        onToggle={() => { toggle(row.key) }}
        onTitleActivate={() => { void openWorkspaceFile(row.path) }}
        headerAccessory={row.section === 'combined' ? null : (
          <div className={css.fileActions}>
            {fileActions(row).map(action => (
              <Button
                key={action.id}
                variant="ghost"
                size="sm"
                className={css.action}
                disabled={pendingOps[row.path] !== undefined}
                loading={pendingOps[row.path] === action.id}
                onClick={action.run}
              >
                {action.label}
              </Button>
            ))}
            <Tooltip label={t('file.more')} portal side="bottom">
              <Button
                variant="ghost"
                size="sm"
                className={css.more}
                aria-label={t('file.more')}
                aria-haspopup="menu"
                aria-expanded={menuRow === row || undefined}
                disabled={pendingOps[row.path] !== undefined}
                loading={pendingOps[row.path] !== undefined}
                onClick={(event) => {
                  fileMenuAnchor.current = event.currentTarget
                  setFileMenuKey(menuRow === row ? null : row.key)
                }}
              >
                <IconEllipsisOutline16 />
              </Button>
            </Tooltip>
          </div>
        )}
      >
        {hunksFor(row)}
      </DisclosureRow>
    </div>
  )

  const scopeLabel = scope === 'branch' && baseRef !== null
    ? `${t('scope.branch')} · ${baseRef}`
    : t('scope.worktree')
  const normalizedQuery = query.trim().toLowerCase()
  const branchItems = branches
    .filter(branch => normalizedQuery.length === 0 || branch.name.toLowerCase().includes(normalizedQuery))
    .map(branch => ({
      id: `ref:${branch.name}`,
      label: branch.name,
    }))

  const closeMenu = (): void => {
    setMenuOpen(false)
    setQuery('')
  }
  const loadBranches = (): void => {
    if (cwd === undefined) return
    setBranchLoading(true)
    void gitBranchList(cwd).then((listed) => {
      if (listed?.ok !== true) {
        setBranches([])
        notifyError(listed?.message ?? t('error.branches'), loadBranches)
        return
      }
      const nextBranches = listed.branches ?? []
      setBranches(nextBranches)
      if (scope === 'worktree' && baseRef === null) setBaseRef(pickBranchBase(nextBranches, listed.defaultRef))
    }).catch((reason: unknown) => {
      notifyError(reason instanceof Error ? reason.message : t('error.branches'), loadBranches)
    }).finally(() => { setBranchLoading(false) })
  }

  const stagedRows = visibleRows.filter(row => row.section === 'staged')
  const unstagedRows = visibleRows.filter(row => row.section === 'unstaged')
  const combinedRows = visibleRows.filter(row => row.section === 'combined')

  const activeHunkPosition = activeCursor === null
    ? -1
    : navigableHunks.findIndex(stop => stop.rowKey === activeCursor.rowKey && stop.hunkIndex === activeCursor.hunkIndex)

  return (
    <div
      ref={rootRef}
      className={css.root}
      data-diff-panel
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className={css.toolbar}>
        <Menu
          open={menuOpen}
          portal
          onClose={closeMenu}
          selectedId={scope === 'worktree' ? 'worktree' : `ref:${baseRef ?? ''}`}
          filter={{
            value: query,
            placeholder: t('scope.search'),
            label: t('scope.search'),
            onChange: setQuery,
          }}
          onSelect={(id) => {
            closeMenu()
            if (id === 'worktree') {
              setScope('worktree')
              setBaseRef(null)
              reload()
              return
            }
            const name = id.startsWith('ref:') ? id.slice(4) : id
            setScope('branch')
            setBaseRef(name)
            reload()
          }}
          items={[
            { id: 'worktree', label: t('scope.worktree') },
            { type: 'separator', id: 'sep-scope' },
            { type: 'label', id: 'branch-label', text: t('scope.branch') },
            ...branchItems,
          ]}
          anchor={(
            <Button
              variant="ghost"
              size="sm"
              type="button"
              className={css.scope}
              aria-label={scopeLabel}
              loading={branchLoading}
              onClick={() => {
                const next = !menuOpen
                setMenuOpen(next)
                if (next) loadBranches()
              }}
            >
              {scopeLabel}
            </Button>
          )}
        />
        <button
          type="button"
          className={css.action}
          onClick={() => { setOpenKeys(new Set()) }}
        >
          {t('collapseAll')}
        </button>
        <button
          type="button"
          className={css.action}
          onClick={() => { setOpenKeys(new Set(visibleRows.map(row => row.key))) }}
        >
          {t('expandAll')}
        </button>
        <div className={css.viewTools}>
          <Tooltip label={t(split ? 'view.unified' : 'view.split')} side="bottom">
            <button
              type="button"
              className={css.refresh}
              aria-pressed={split}
              aria-label={t('view.splitAria')}
              data-diff-tool="split"
              onClick={() => { setSplit(value => !value) }}
            >
              <IconCompareSplitOutlineRegular />
            </button>
          </Tooltip>
          <Tooltip label={t(wrap ? 'view.nowrap' : 'view.wrap')} side="bottom">
            <button
              type="button"
              className={css.refresh}
              aria-pressed={wrap}
              aria-label={t('view.wrapAria')}
              data-diff-tool="wrap"
              onClick={() => { setWrap(value => !value) }}
            >
              {wrap ? <IconNowrapFillRegular /> : <IconWrapFillRegular />}
            </button>
          </Tooltip>
          <Tooltip label={t('refresh')} side="bottom">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              className={css.refresh}
              aria-label={t('refresh')}
              loading={loading}
              onClick={() => { reload() }}
            >
              <IconRefreshOutline16 size={14} />
            </Button>
          </Tooltip>
        </div>
      </div>
      <div className={css.hintBar} data-diff-hints>
        <span className={css.hintList}>
          {DIFF_HINT_ITEMS.map(item => (
            <span key={item.labelKey} className={css.hintItem}>
              <kbd className={css.hintKey}>{item.keys}</kbd>
              <span>{t(item.labelKey)}</span>
            </span>
          ))}
        </span>
        {activeHunkPosition >= 0 && navigableHunks.length > 0 ? (
          <span className={css.hintCounter} data-diff-hunk-counter>
            {t('hint.hunkCounter', { current: String(activeHunkPosition + 1), total: String(navigableHunks.length) })}
          </span>
        ) : null}
      </div>
      <div className={css.body}>
        {cwd === undefined ? (
          <p className={css.message}>{t('empty.cwd')}</p>
        ) : error !== null ? (
          null
        ) : !available ? (
          loading ? null : <p className={css.message} data-diff-unavailable>{t('unavailable')}</p>
        ) : (
          <>
            {entries !== null && scope === 'worktree' ? (
              <>
                {truncated ? <p className={css.message}>{t('truncated')}</p> : null}
                {stagedRows.length === 0 && unstagedRows.length === 0 ? (
                  <p className={css.message}>{t('empty.changes')}</p>
                ) : (
                  <>
                    {stagedRows.length > 0 ? (
                      <section>
                        <h4 className={css.group}>{t('group.staged')}</h4>
                        {stagedRows.map(fileRow)}
                      </section>
                    ) : null}
                    {unstagedRows.length > 0 ? (
                      <section>
                        <h4 className={css.group}>{t('group.unstaged')}</h4>
                        {unstagedRows.map(fileRow)}
                      </section>
                    ) : null}
                  </>
                )}
              </>
            ) : combinedRows.length === 0 ? (
              <p className={css.message}>{t('empty.changes')}</p>
            ) : (
              <>
                {truncated ? <p className={css.message}>{t('truncated')}</p> : null}
                {combinedRows.map(fileRow)}
              </>
            )}
          </>
        )}
      </div>
      <Menu
        open={menuRow !== undefined}
        anchor={null}
        anchorRef={fileMenuAnchor}
        portal
        autoFocus
        align="end"
        items={menuRow === undefined ? [] : fileActions(menuRow)}
        onClose={() => { setFileMenuKey(null) }}
        onSelect={(id) => {
          setFileMenuKey(null)
          if (menuRow !== undefined && pendingOps[menuRow.path] === undefined) fileActions(menuRow).find(action => action.id === id)?.run()
        }}
      />
      <Modal
        open={discardPath !== null}
        onClose={() => { setDiscardPath(null) }}
        title={t('discard.title')}
        closeLabel={t('discard.cancel')}
        description={t('discard.body')}
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setDiscardPath(null) }}>{t('discard.cancel')}</Button>
            <Button
              variant="primary"
              onClick={() => {
                const path = discardPath
                setDiscardPath(null)
                /* v8 ignore next -- confirm is only rendered while discardPath is set. */
                if (path !== null) void runOp(gitDiscard, path, 'discard')
              }}
            >
              {t('discard.confirm')}
            </Button>
          </>
        )}
      />
      {notification !== null && <Toast key={notification.id} text={notification.text}
        tone="error" holdMs={null} dismissLabel={t('feedback.close')}
        actions={[{ label: t('retry'), onClick: notification.retry }]}
        onDone={() => { setNotification(null) }} />}
    </div>
  )
}
