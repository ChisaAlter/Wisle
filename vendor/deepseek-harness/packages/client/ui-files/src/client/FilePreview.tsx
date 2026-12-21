import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronRightOutline14,
  MarkdownText,
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { UseSessions } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import {
  formatFileCommentRange,
  normalizeFileCommentRange,
  selectionToLineRange,
  type SelectedLineRange,
} from './fileCommentAnnotations.ts'
import { installFileEditorDismissal } from './fileEditorDismissal.ts'
import { FloatingPreviewButton } from './FloatingPreviewButton.tsx'
import { CodeEditorSurface, type CodeEditorSurfaceHandle } from './CodeEditorSurface.tsx'
import { fileBreadcrumbs } from './filePath.ts'
import { clampFileLine, resolveCenteredFileLineScrollTop } from './fileLineReveal.ts'
import { isMarkdownPreviewFile } from './filePreviewMode.ts'
import { FileSaveCoordinator, type FileSaveResult } from './fileSaveCoordinator.ts'
import { NS } from './locales.ts'
import { isRemoteFilesSession, type FilesShellInjected, type ReadFileResult } from './shell.ts'
import { isWorkspaceImagePreviewPath } from './workspacePreview.ts'
import { desktopFileTitle, parseDesktopFileAddress, toDesktopRelativePath, type DesktopFileBuffer } from './desktop-files.ts'
import { SidebarFilesPanel, type SidebarFilesPanelProps } from './FilesPanel.tsx'
import type { DesktopFileSave, DesktopFileStateInjected } from './desktop-file-state.ts'
import css from './FilePreview.module.css'

/** Everything the editor reads: its file identity, buffer, IPC, and copy. */
export interface FilePreviewProps extends PropsLocale<typeof NS>, FilesShellInjected {
  sessionId: string | undefined
  useSessions: UseSessions
  relativePath: string
  revealLine?: number | undefined
  revealRequestId?: number | undefined
  active: boolean
  onDirtyChange: (dirty: boolean) => void
  readBuffer: () => DesktopFileBuffer | undefined
  writeBuffer: (buffer: DesktopFileBuffer | null) => void
  flushBuffer?: (() => void) | undefined
  registerSave: (save: DesktopFileSave | null) => void
  /** Workspace root override for a caller that owns the file's Session (the Sidebar adapter). */
  workspaceCwd?: string | undefined
}

/** Props the Sidebar adapter needs from its tab plus the shared shell face. */
export type SidebarFilePreviewProps =
  & UseSidebarRightTabInfoProps
  & SidebarFilesPanelProps
  & DesktopFileStateInjected

/** The one framework seat the adapter needs from the keyed tab slot. */
type UseSidebarRightTabInfoProps = { useTabInfo: () => { readonly tab: SidebarTabRecord } }
type SidebarTabRecord = Pick<ReturnType<UseSidebarRightTabInfo>['tab'], 'id' | 'contentId' | 'visible'> & {
  readonly navigation: Pick<ReturnType<UseSidebarRightTabInfo>['tab']['navigation'], 'params' | 'revision'>
}

/** Live title projection also covers empty viewer records restored from older layouts. */
export function SidebarFileTitle({ useTabInfo, t }: Pick<SidebarFilePreviewProps, 'useTabInfo' | 't'>): ReactNode {
  return desktopFileTitle(useTabInfo().tab.contentId, t)
}

const RENDER_MARKDOWN_KEY = 'dshd.renderMarkdown'
const FILE_WORD_WRAP_KEY = 'dshd.fileWordWrap'
const FILE_SAVE_DEBOUNCE_MS = 500
function currentCwd(sessionId: string | undefined, useSessions: FilePreviewProps['useSessions']): string | undefined {
  return useSessions((s) => {
    if (sessionId !== undefined) return sessionWorkingDirectory(s.byId[sessionId as SessionId])
    const id = Object.values(s.byId)
      .find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
    const next = id === undefined ? undefined : sessionWorkingDirectory(s.byId[id])
    return next ? next : undefined
  })
}

/**
 * Adapt one Sidebar file tab to the existing editor.
 *
 * The editor's implementation is unchanged: this only translates the tab's
 * stable address into the session/relative-path pair it already consumes and
 * binds that tab's draft slot.
 * @param props - live tab information, shell face, and copy.
 * @returns the editable file viewer.
 */
export function SidebarFilePreview(props: SidebarFilePreviewProps): ReactNode {
  const {
    useTabInfo, useSessions, listDir, readFile, readFileMedia, mentionFile, writeFile,
    listEditors, openInEditor, showItemInFolder, openWithSystemDefault, appendComposerText,
    readFileBuffer, writeFileBuffer, flushFileBuffer, registerFileSave, t,
  } = props
  const { tab } = useTabInfo()
  const parsed = parseDesktopFileAddress(tab.contentId)
  const sessionId = parsed?.sessionId
  const revealLine = typeof tab.navigation.params === 'object'
    && 'line' in tab.navigation.params
    && typeof tab.navigation.params.line === 'number'
    ? tab.navigation.params.line
    : undefined
  const workspaceCwd = useSessions(state => sessionId === undefined
    ? undefined
    : sessionWorkingDirectory(state.byId[sessionId as SessionId]))
  const relativePath = parsed === undefined ? undefined : toDesktopRelativePath(parsed.path, workspaceCwd)
  const address = tab.contentId
  const flushFileBufferRef = useRef(flushFileBuffer)
  flushFileBufferRef.current = flushFileBuffer
  useEffect(() => () => { flushFileBufferRef.current?.(address) }, [address])
  // Earlier guide entries persisted a page address for this resource viewer.
  // Reuse the directory body without changing its layout or reading that URI.
  if (relativePath === undefined) return <SidebarFilesPanel {...props} />
  return (
    <FilePreview
      key={address}
      useSessions={useSessions}
      sessionId={sessionId}
      relativePath={relativePath}
      revealLine={revealLine}
      revealRequestId={tab.navigation.revision}
      active={tab.visible}
      workspaceCwd={workspaceCwd}
      onDirtyChange={() => {}}
      readBuffer={() => readFileBuffer(address)}
      writeBuffer={(buffer: DesktopFileBuffer | null) => { writeFileBuffer(address, buffer) }}
      flushBuffer={flushFileBuffer === undefined ? undefined : () => { flushFileBuffer(address) }}
      registerSave={(save) => { registerFileSave(tab.id, address, save) }}
      listDir={listDir}
      readFile={readFile}
      readFileMedia={readFileMedia}
      mentionFile={mentionFile}
      writeFile={writeFile}
      listEditors={listEditors}
      openInEditor={openInEditor}
      showItemInFolder={showItemInFolder}
      openWithSystemDefault={openWithSystemDefault}
      appendComposerText={appendComposerText}
      t={t}
    />
  )
}

function fileName(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/')
  return slash < 0 ? relativePath : relativePath.slice(slash + 1)
}

function basenameOf(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/')
  const trimmed = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
  const slash = trimmed.lastIndexOf('/')
  return slash < 0 ? trimmed : trimmed.slice(slash + 1)
}

/**
 * @param key - localStorage flag stored as `'1'` / `'0'`.
 * @returns true only when the stored value is `'1'`; missing or unreadable is false.
 */
function readStoredFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

/**
 * Persist a boolean flag as `'1'` / `'0'`.
 * @param key - localStorage key.
 * @param value - stored preference.
 */
function writeStoredFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0')
  } catch {
    // Quota / private mode: the in-memory toggle still applies this session.
  }
}

/**
 * Format a selected line span as the composer payload for 「添加到对话」.
 * @param relativePath - workspace-relative path, backtick-wrapped in the header.
 * @param startLine - inclusive 1-based first line.
 * @param endLine - inclusive 1-based last line.
 * @param contents - full editor text; whole lines in the span are fenced as `text`.
 * @returns header plus a `text` fence of the selected lines.
 */
function formatFileCommentComposerText(
  relativePath: string,
  startLine: number,
  endLine: number,
  contents: string,
): string {
  const selectedLines = contents.split('\n').slice(startLine - 1, endLine).join('\n')
  const header = `${formatFileCommentRange(startLine, endLine)} \`${relativePath}\``
  return `${header}\n\n\`\`\`text\n${selectedLines}\n\`\`\``
}

function base64ToBlobUrl(mime: string, base64: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return URL.createObjectURL(new Blob([bytes], { type: mime }))
}

function completeText(result: ReadFileResult): string | null {
  return result.ok && !result.binary && !result.truncated && typeof result.text === 'string' ? result.text : null
}

/** Highlight the differing region without running a full diff on every keystroke. */
function DraftComparison({ disk, draft, t }: { disk: string; draft: string; t: FilePreviewProps['t'] }) {
  const [open, setOpen] = useState(false)
  const [start, suffix] = useMemo(() => {
    let begin = 0
    let end = 0
    if (open) {
      const limit = Math.min(disk.length, draft.length)
      while (begin < limit && disk[begin] === draft[begin]) begin++
      while (begin + end < limit && disk.at(-end - 1) === draft.at(-end - 1)) end++
    }
    return [begin, end] as const
  }, [disk, draft, open])
  const render = (text: string) => {
    const end = text.length - suffix
    return <pre>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</pre>
  }
  return <details onToggle={event => { setOpen(event.currentTarget.open) }}>
    <summary>{t('conflict.compare')}</summary>
    {open && <>
      {t('conflict.disk')}{render(disk)}
      {t('conflict.mine')}{render(draft)}
    </>}
  </details>
}

/**
 * Single-file occupant of `surfaces.file`. Debounced writes, explicit Save and
 * close all use the same queue. A reread never advances a dirty buffer's base:
 * only a confirmed write or accepting the disk copy can resolve a conflict.
 * The surfaces shell persists dirty buffers across reload. Markdown
 * Source/Rendered defaults to Source via `dshd.renderMarkdown`. Jump-to-line
 * (`revealLine` / `revealRequestId`) scrolls the source textarea and shows
 * source while that reveal is pending. A non-collapsed textarea selection
 * shows 「添加到对话」; that control appends an `L` range plus a `text` fence
 * through `appendComposerText`. Outside click and Escape dismiss the selection.
 * @param props - session-maybe seats, relativePath owner, read/write IPC, and copy.
 * @returns the preview panel.
 */
export function FilePreview({
  sessionId,
  useSessions,
  relativePath,
  revealLine,
  revealRequestId,
  active,
  onDirtyChange,
  readBuffer,
  writeBuffer,
  flushBuffer,
  registerSave,
  readFile,
  readFileMedia,
  writeFile,
  appendComposerText,
  workspaceCwd,
  t,
}: FilePreviewProps): ReactNode {
  const selectedCwd = currentCwd(sessionId, useSessions)
  const sessionSummary = useSessions(s => (sessionId === undefined ? undefined : s.byId[sessionId as SessionId]))
  const remoteReadOnly = isRemoteFilesSession(sessionId, sessionSummary)
  const cwd = workspaceCwd ?? selectedCwd
  const isImage = isWorkspaceImagePreviewPath(relativePath)
  const isMarkdown = isMarkdownPreviewFile(relativePath)
  const floatingPreviewAddress = sessionId === undefined
    ? undefined
    : sessionFileAddress(sessionId, relativePath)
  const projectName = cwd === undefined ? '' : basenameOf(cwd)
  const crumbs = fileBreadcrumbs(projectName, relativePath)
  const seed = readBuffer()
  const [text, setText] = useState<string>(() => seed?.text ?? '')
  const [draft, setDraft] = useState<string>(() => seed?.draft ?? '')
  const [media, setMedia] = useState<{ readonly url: string | null } | null>(null)
  const mediaUrlRef = useRef<string | null>(null)
  const replaceMediaUrl = useCallback((nextUrl: string | null): void => {
    const previous = mediaUrlRef.current
    if (previous !== null && previous !== nextUrl) {
      URL.revokeObjectURL(previous)
    }
    mediaUrlRef.current = nextUrl
  }, [])
  const [binary, setBinary] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notification, setNotification] = useState<{ id: number; text: string; retry: 'read' | 'save' } | null>(null)
  const notificationId = useRef(0)
  const [readGeneration, setReadGeneration] = useState(0)
  const [saving, setSaving] = useState(false)
  // undefined = no conflict; null = not a complete, comparable disk version.
  const [conflict, setConflict] = useState<string | null | undefined>(undefined)
  const conflictRef = useRef<string | null | undefined>(undefined)
  const showConflict = useCallback((disk: string | null | undefined) => {
    conflictRef.current = disk
    setConflict(disk)
  }, [])
  const notifyError = useCallback((message: string, retry: 'read' | 'save'): void => {
    setNotification({ id: ++notificationId.current, text: message, retry })
  }, [])
  const [renderMarkdown, setRenderMarkdown] = useState(() => readStoredFlag(RENDER_MARKDOWN_KEY))
  const [wordWrap, setWordWrap] = useState(() => readStoredFlag(FILE_WORD_WRAP_KEY))
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(null)
  const [saved, setSaved] = useState(false)
  const savedTimer = useRef<number | null>(null)
  const [ready, setReady] = useState(seed !== undefined)
  const loadedRef = useRef(seed !== undefined)
  const textRef = useRef(seed?.text ?? '')
  const draftRef = useRef(seed?.draft ?? '')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const editorSurfaceRef = useRef<CodeEditorSurfaceHandle | null>(null)
  const findOpenRef = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const handledRevealRequestIdRef = useRef<number | null>(null)
  const [selectedLineRange, setSelectedLineRange] = useState<SelectedLineRange | null>(null)
  textRef.current = text
  draftRef.current = draft

  const readBufferRef = useRef(readBuffer)
  readBufferRef.current = readBuffer
  const writeBufferRef = useRef(writeBuffer)
  writeBufferRef.current = writeBuffer
  const flushBufferRef = useRef(flushBuffer)
  flushBufferRef.current = flushBuffer
  const readFileRef = useRef(readFile)
  readFileRef.current = readFile
  const writeFileRef = useRef(writeFile)
  writeFileRef.current = writeFile
  const tRef = useRef(t)
  tRef.current = t
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd

  useEffect(() => {
    if (cwd === undefined) {
      setError(t('empty.cwd'))
      setNotification(null)
      // Keep text/draft: a transient missing cwd must not wipe unsaved edits.
      return
    }
    if (!active && loadedRef.current) return
    let cancelled = false
    const markReady = (): void => {
      loadedRef.current = true
      setReady(true)
    }
    const applyError = (message: string): void => {
      const remembered = readBufferRef.current()
      setError(message)
      notifyError(message, 'read')
      replaceMediaUrl(null)
      setMedia(null)
      if (draftRef.current !== textRef.current) {
        showConflict(null)
        markReady()
        return
      }
      if (remembered !== undefined && remembered.draft !== remembered.text) {
        showConflict(null)
        setText(remembered.text)
        setDraft(remembered.draft)
        markReady()
        return
      }
      setText('')
      setDraft('')
      writeBufferRef.current(null)
      markReady()
    }
    if (isImage) {
      void readFileMedia(cwd, relativePath).then((result) => {
        if (cancelled) return
        if (!result.ok || result.mime === undefined || result.base64 === undefined) {
          applyError(result.message ?? t('error.read'))
          return
        }
        const isTruncated = result.truncated === true
        let nextUrl: string | null = null
        if (!isTruncated) {
          try {
            nextUrl = base64ToBlobUrl(result.mime, result.base64)
          } catch {
            applyError(t('error.read'))
            return
          }
        }
        setError(null)
        setNotification(null)
        setBinary(false)
        setTruncated(isTruncated)
        replaceMediaUrl(nextUrl)
        setMedia({ url: nextUrl })
        setText('')
        setDraft('')
        writeBufferRef.current(null)
        markReady()
      }).catch(() => {
        if (!cancelled) applyError(t('error.read'))
      })
    } else {
      void readFile(cwd, relativePath).then((result) => {
        if (cancelled) return
        if (!result.ok) {
          applyError(result.message ?? t('error.read'))
          return
        }
        setError(null)
        setNotification(null)
        setBinary(result.binary === true)
        setTruncated(result.truncated === true)
        const next = result.text ?? ''
        const remembered = readBufferRef.current()
        const buffer = draftRef.current !== textRef.current
          ? { text: textRef.current, draft: draftRef.current } : remembered
        const disk = completeText(result)
        if (buffer && buffer.draft !== buffer.text && disk !== buffer.draft) {
          showConflict(disk === buffer.text ? undefined : disk)
          setText(buffer.text)
          setDraft(buffer.draft)
          writeBufferRef.current(buffer)
        } else {
          showConflict(undefined)
          setText(next)
          setDraft(next)
          writeBufferRef.current({ text: next, draft: next })
        }
        replaceMediaUrl(null)
        setMedia(null)
        setSaved(false)
        markReady()
      }).catch(() => {
        if (!cancelled) applyError(t('error.read'))
      })
    }
    return () => { cancelled = true }
  }, [cwd, relativePath, readFile, readFileMedia, t, isImage, active, readGeneration, notifyError, replaceMediaUrl, showConflict])

  const viewableText = ready && error === null && !isImage && !binary && !truncated
  const editable = !remoteReadOnly && viewableText
  // Dirty tracks buffer divergence even when cwd/error/truncated/binary block a
  // clean preview, so tab-close confirm still runs and Save/Source stay reachable.
  const dirty = !isImage && !remoteReadOnly && draft !== text
  const canSave = !remoteReadOnly && cwd !== undefined && dirty && conflict === undefined
  const showEditor = ready && !isImage && (dirty || viewableText)
  const revealActive = typeof revealLine === 'number' && typeof revealRequestId === 'number'
  const revealHandled = handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId
  const showRenderedMarkdown = isMarkdown && renderMarkdown && !(revealActive && !revealHandled)
  const markdownLabels = useMemo(() => ({
    code: { copyLabel: t('preview.copy'), copiedLabel: t('preview.copied') },
    footnotes: t('preview.footnotes'),
  }), [t])

  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange
  useEffect(() => {
    onDirtyChangeRef.current(dirty)
  }, [dirty])
  useEffect(() => () => { onDirtyChangeRef.current(false) }, [])

  useEffect(() => {
    handledRevealRequestIdRef.current = null
    findOpenRef.current = false
    setMedia(null)
    return () => {
      flushBufferRef.current?.()
      replaceMediaUrl(null)
    }
  }, [relativePath, replaceMediaUrl])

  useEffect(() => {
    if (typeof revealLine !== 'number' || typeof revealRequestId !== 'number') return
    if (handledRevealRequestIdRef.current === revealRequestId) return
    if (!ready) return
    const textarea = textareaRef.current
    if (textarea === null) return
    const line = clampFileLine(draft, revealLine)
    const rect = textarea.getBoundingClientRect()
    const parsed = Number.parseFloat(window.getComputedStyle(textarea).lineHeight)
    const lineHeight = Number.isFinite(parsed) && parsed > 0 ? parsed : 20
    textarea.scrollTop = resolveCenteredFileLineScrollTop({
      scrollTop: textarea.scrollTop,
      scrollHeight: textarea.scrollHeight,
      viewportTop: rect.top,
      viewportHeight: textarea.clientHeight,
      fileTop: 0,
      estimatedLine: { top: (line - 1) * lineHeight, height: lineHeight },
    })
    editorSurfaceRef.current?.syncScroll()
    handledRevealRequestIdRef.current = revealRequestId
  }, [ready, draft, revealLine, revealRequestId, showRenderedMarkdown])

  const persistContents = async (
    persistCwd: string | undefined,
    persistPath: string,
    contents: string,
    isCurrent: () => boolean,
    reviewedDisk?: string,
  ): Promise<FileSaveResult> => {
    if (persistCwd === undefined || conflictRef.current !== reviewedDisk) return { ok: false }
    const expected = reviewedDisk ?? textRef.current
    setSaving(true)
    try {
      const readDisk = async (): Promise<string | null> => {
        try { return completeText(await readFileRef.current(persistCwd, persistPath)) }
        catch { return null }
      }
      const latest = await readDisk()
      if (!isCurrent()) return { ok: false }
      if (latest !== expected && latest !== contents) {
        showConflict(latest)
        return { ok: false }
      }
      if (latest !== contents) {
        const result = await writeFileRef.current(persistCwd, persistPath, contents, expected)
        if (!isCurrent()) return { ok: result.ok }
        if (!result.ok) {
          if (result.code === 'FILE_CHANGED') {
            const current = await readDisk()
            if (isCurrent()) showConflict(current)
          } else notifyError(result.message ?? tRef.current('error.write'), 'save')
          return { ok: false }
        }
      }
      showConflict(undefined)
      setNotification(null)
      setError(null)
      setTruncated(false)
      setBinary(false)
      return { ok: true }
    } catch {
      if (isCurrent()) notifyError(tRef.current('error.write'), 'save')
      return { ok: false }
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  const persistContentsRef = useRef(persistContents)
  persistContentsRef.current = persistContents

  // Unmount/Discard must not flush. Hook destroy runs in declaration order, so
  // this empty-deps cleanup runs before dispose; relativePath change skips it.
  useEffect(() => () => {
    persistContentsRef.current = () => Promise.resolve({ ok: false })
  }, [])

  const coordinatorRef = useRef<FileSaveCoordinator | null>(null)
  useEffect(() => {
    const persistPath = relativePath
    let disposed = false
    const coordinator = new FileSaveCoordinator({
      debounceMs: FILE_SAVE_DEBOUNCE_MS,
      persist: (contents, reviewedDisk) => persistContentsRef.current(cwdRef.current, persistPath, contents, () => !disposed, reviewedDisk),
      onPendingChange: () => {},
      onConfirmed: (contents) => {
        if (disposed) return
        textRef.current = contents
        setText(contents)
        writeBufferRef.current({ text: contents, draft: draftRef.current })
      },
    })
    coordinatorRef.current = coordinator
    return () => {
      disposed = true
      coordinator.dispose()
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null
    }
  }, [relativePath])

  const saveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false))
  const inFlightSave = useRef<Promise<boolean> | null>(null)
  const saveOnce = async (reviewedDisk?: string): Promise<boolean> => {
    if (cwd === undefined || !dirty || conflictRef.current !== reviewedDisk) return false
    // Snapshot the draft before any await: characters typed while the write is
    // in flight must stay dirty instead of being marked saved. The coordinator
    // queue also serializes this write with the 500ms debounce persist, and
    // onConfirmed records the exact written contents as the new baseline.
    const contents = draftRef.current
    const coordinator = coordinatorRef.current
    /* v8 ignore next -- the coordinator effect runs before any save trigger can fire. */
    if (coordinator === null) return false
    setSaving(true)
    let ok: boolean
    try { ok = await coordinator.flush(contents, reviewedDisk) }
    finally { setSaving(false) }
    if (!ok) return false
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
    setSaved(draftRef.current === contents)
    savedTimer.current = window.setTimeout(() => { setSaved(false); savedTimer.current = null }, 1200)
    return true
  }
  const save = (reviewedDisk?: string): Promise<boolean> => {
    if (inFlightSave.current !== null) return inFlightSave.current
    const pending = saveOnce(reviewedDisk)
    inFlightSave.current = pending
    const finish = (): void => { if (inFlightSave.current === pending) inFlightSave.current = null }
    void pending.then(finish, finish)
    return pending
  }
  saveRef.current = save
  useEffect(() => () => {
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
  }, [])

  useEffect(() => {
    registerSave(Object.assign(() => saveRef.current(), {
      hasConflict: () => conflictRef.current !== undefined,
      pause: () => coordinatorRef.current?.pause() ?? null,
      resume: () => { coordinatorRef.current?.resume() },
    }))
    return () => { registerSave(null) }
  }, [registerSave])

  useEffect(() => {
    if (!active || !dirty) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return
      event.preventDefault()
      void saveRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [active, dirty])

  useEffect(() => {
    if (!active || !showEditor || showRenderedMarkdown) return
    const onFindKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key !== 'f' && key !== 'h') return
      const root = rootRef.current
      const target = event.target instanceof Element ? event.target : document.activeElement
      const inRoot = root !== null && target instanceof Node && root.contains(target)
      const inOtherEditable = !inRoot && target instanceof Element
        && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null
      if (inOtherEditable) return
      if (!inRoot && document.activeElement !== document.body && document.activeElement !== null) return
      event.preventDefault()
      if (key === 'h') editorSurfaceRef.current?.openReplace()
      else editorSurfaceRef.current?.openFind()
    }
    window.addEventListener('keydown', onFindKeyDown)
    return () => { window.removeEventListener('keydown', onFindKeyDown) }
  }, [active, showEditor, showRenderedMarkdown])

  useEffect(() => {
    if (!showEditor || showRenderedMarkdown) {
      findOpenRef.current = false
      return
    }
    const root = rootRef.current
    if (root === null) return
    const onEscapeCapture = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || !findOpenRef.current) return
      const targetInRoot = event.target instanceof Node && root.contains(event.target)
      const activeInRoot = document.activeElement instanceof Node && root.contains(document.activeElement)
      if (!targetInRoot && !activeInRoot) return
      event.preventDefault()
      event.stopImmediatePropagation()
      editorSurfaceRef.current?.closeFind()
    }
    document.addEventListener('keydown', onEscapeCapture, true)
    return () => { document.removeEventListener('keydown', onEscapeCapture, true) }
  }, [showEditor, showRenderedMarkdown])

  useEffect(() => {
    const root = rootRef.current
    const editor = textareaRef.current
    if (root === null || editor === null) return
    return installFileEditorDismissal({
      root,
      editor,
      isBlocked: () => false,
      onDismiss: () => { setSelectedLineRange(null) },
    })
  }, [showEditor, showRenderedMarkdown])

  const applyDraft = (next: string): void => {
    if (remoteReadOnly) return
    setSaved(false)
    draftRef.current = next
    setDraft(next)
    writeBufferRef.current({ text: textRef.current, draft: next })
    coordinatorRef.current?.change(next)
  }

  const acceptDisk = async (disk: string): Promise<void> => {
    const coordinator = coordinatorRef.current
    const before = draftRef.current
    if (!coordinator || cwd === undefined) return
    setSaving(true)
    const current = await readFile(cwd, relativePath).then(completeText, () => null)
    if (coordinator !== coordinatorRef.current) return
    setSaving(false)
    if (current !== disk || before !== draftRef.current) {
      showConflict(current)
      return
    }
    coordinator.discard()
    textRef.current = draftRef.current = disk
    setText(disk)
    setDraft(disk)
    writeBufferRef.current(null)
    setError(null)
    setBinary(false)
    setTruncated(false)
    setNotification(null)
    showConflict(undefined)
  }

  const syncTextareaSelection = (textarea: HTMLTextAreaElement): void => {
    if (textarea.selectionStart === textarea.selectionEnd) {
      setSelectedLineRange(null)
      return
    }
    setSelectedLineRange(
      selectionToLineRange(textarea.value, textarea.selectionStart, textarea.selectionEnd),
    )
  }

  const addSelectionToChat = (range: SelectedLineRange): void => {
    /* v8 ignore next -- optional inject / session-maybe; production apply always binds it. */
    if (appendComposerText === undefined || sessionId === undefined) return
    const { startLine, endLine } = normalizeFileCommentRange(range)
    appendComposerText(
      sessionId,
      formatFileCommentComposerText(relativePath, startLine, endLine, draftRef.current),
    )
  }

  return (
    <div ref={rootRef} className={css.root} data-file-preview>
      <div className={css.toolbar}>
        <p className={css.crumbs} data-file-breadcrumbs>
          {crumbs.map((crumb, index) => (
            <span key={crumb.path || 'project'} className={css.crumb}>
              {index > 0 ? <IconChevronRightOutline14 className={css.crumbSep} /> : null}
              <span
                className={clsx(css.crumbLabel, crumb.kind === 'file' && css.crumbFile)}
                title={crumb.path || projectName}
              >
                {crumb.label}
              </span>
            </span>
          ))}
        </p>
        {isMarkdown && (viewableText || dirty) ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              const next = !showRenderedMarkdown
              setRenderMarkdown(next)
              writeStoredFlag(RENDER_MARKDOWN_KEY, next)
              if (typeof revealRequestId !== 'number') return
              setHandledReveal(next ? { path: relativePath, requestId: revealRequestId } : null)
            }}
          >
            {showRenderedMarkdown ? t('preview.source') : t('preview.render')}
          </Button>
        ) : null}
        {viewableText || dirty ? (
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={wordWrap}
            aria-label={t('preview.wrap')}
            onClick={() => {
              setWordWrap((open) => {
                const next = !open
                writeStoredFlag(FILE_WORD_WRAP_KEY, next)
                return next
              })
            }}
          >
            {t('preview.wrap')}
          </Button>
        ) : null}
        {floatingPreviewAddress === undefined ? null : (
          <FloatingPreviewButton
            resourceAddress={floatingPreviewAddress}
            useSessions={useSessions}
            t={t}
          />
        )}
        {selectedLineRange !== null && showEditor && !showRenderedMarkdown ? (
          <Tooltip label={t('preview.comment')} side="bottom">
            <Button
              variant="ghost"
              size="sm"
              onMouseDown={(event) => { event.preventDefault() }}
              onClick={() => { addSelectionToChat(selectedLineRange) }}
            >
              {t('preview.comment')}
            </Button>
          </Tooltip>
        ) : null}
        {editable || dirty ? (
          <Button
            variant="primary"
            size="sm"
            shape="pill"
            disabled={!canSave}
            loading={saving}
            feedback={saving ? t('preview.saving') : saved ? t('preview.saved') : undefined}
            onClick={() => { void save() }}
          >
            {t('preview.save')}
          </Button>
        ) : null}
      </div>
      {conflict !== undefined && cwd !== undefined && (
        <div className={css.conflict} role="alert">
          <span>{t(conflict === null ? 'error.incomplete' : 'error.changed')}</span>
          {conflict === null ? (
            <Button variant="outline" size="sm" onClick={() => { setReadGeneration(value => value + 1) }}>{t('refresh')}</Button>
          ) : (
            <>
              <DraftComparison disk={conflict} draft={draft} t={t} />
              <Button variant="outline" size="sm" disabled={saving} onClick={() => { void acceptDisk(conflict) }}>{t('conflict.accept')}</Button>
              <Button
                variant="outline"
                size="sm"
                disabled={saving || !dirty}
                loading={saving}
                feedback={saving ? t('preview.saving') : undefined}
                onClick={() => { void save(conflict) }}
              >
                {t('conflict.replace')}
              </Button>
            </>
          )}
        </div>
      )}
      <div className={clsx(css.body, showEditor && !showRenderedMarkdown && css.editorBody)}>
        {error !== null && cwd === undefined ? (
          <p className={css.message}>{error}</p>
        ) : null}
        {media !== null ? (
          // A truncated image payload is not decodable; show the notice alone
          // instead of a broken <img>.
          truncated || media.url === null ? (
            <p className={css.message}>{t('preview.truncated')}</p>
          ) : (
            <img
              className={css.image}
              alt={fileName(relativePath)}
              src={media.url}
            />
          )
        ) : binary && !dirty ? (
          <p className={css.message}>{t('preview.binary')}</p>
        ) : !ready ? (
          null
        ) : showEditor ? (
          <>
            {isMarkdown && showRenderedMarkdown ? (
              <MarkdownText
                text={draft}
                labels={markdownLabels}
              />
            ) : (
              <CodeEditorSurface
                value={draft}
                relativePath={relativePath}
                wordWrap={wordWrap}
                readOnly={remoteReadOnly}
                t={t}
                textareaRef={textareaRef}
                surfaceRef={editorSurfaceRef}
                onChange={applyDraft}
                onKeyDown={(event) => {
                  if (event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey
                    && event.key.toLowerCase() === 'z' && !event.nativeEvent.isComposing) {
                    // Replayed Command keys do not invoke AppKit's native redo action.
                    event.preventDefault()
                    // oxlint-disable-next-line typescript/no-deprecated -- No replacement preserves native editing history.
                    document.execCommand('redo')
                  }
                }}
                onSelect={(event) => { syncTextareaSelection(event.currentTarget) }}
                onSelectionSync={syncTextareaSelection}
                onFindOpenChange={(open) => { findOpenRef.current = open }}
              />
            )}
          </>
        ) : truncated ? (
          <>
            <p className={css.message}>{t('preview.truncated')}</p>
            {isMarkdown ? (
              <MarkdownText
                text={text}
                labels={markdownLabels}
              />
            ) : (
              <pre className={css.code}>{text}</pre>
            )}
          </>
        ) : null}
      </div>
      {notification !== null && <Toast
        key={notification.id}
        text={notification.text}
        tone="error"
        holdMs={null}
        dismissLabel={t('unsaved.close')}
        actions={[{
          label: t(notification.retry === 'read' ? 'refresh' : 'preview.save'),
          onClick: () => {
            if (notification.retry === 'read') setReadGeneration(value => value + 1)
            else void saveRef.current()
          },
        }]}
        onDone={() => { setNotification(null) }}
      />}
    </div>
  )
}
