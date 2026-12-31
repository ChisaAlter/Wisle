import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import clsx from 'clsx'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  FileTypeIcon,
  IconChevronRightOutline14,
  IconFolderClose16,
  IconFolderOpen16,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createFileTreeDragMentionController, type FileTreeDragMentionController } from './fileTreeDragMention.ts'
import { filterEntries } from './filter.ts'
import type { DirEntry } from './shell.ts'
import css from './FileTree.module.css'

const TREE_ROW_HEIGHT_PX = 28
const TREE_VIRTUAL_OVERSCAN = 8
const DEFAULT_TREE_VIEWPORT_HEIGHT = 600
const TREE_INDENT_PX = 12

/** A workspace entry with its path relative to session cwd. */
export interface TreeEntry extends DirEntry {
  path: string
}

/** Active inline create or rename prompt inside the file tree. */
export interface FileTreeInlineEdit {
  readonly kind: 'create-file' | 'create-dir' | 'rename'
  readonly parentPath: string
  readonly targetPath?: string | undefined
  readonly initialValue: string
  readonly error?: string | null | undefined
}

type FlattenedTreeRow =
  | {
      readonly kind: 'entry'
      readonly key: string
      readonly entry: TreeEntry
      readonly depth: number
      readonly level: number
      readonly setSize: number
      readonly posInSet: number
      readonly parentPath: string
    }
  | {
      readonly kind: 'inline-create'
      readonly key: string
      readonly edit: FileTreeInlineEdit
      readonly depth: number
    }

export interface FileTreeProps {
  entries: readonly TreeEntry[]
  childrenByPath: Readonly<Record<string, readonly TreeEntry[]>>
  expanded: ReadonlySet<string>
  onToggle: (path: string) => void
  onOpenFile: (path: string) => void
  onMention?: ((path: string) => void) | undefined
  onCopyRelative?: ((path: string) => void) | undefined
  onCopyAbsolute?: ((path: string) => void) | undefined
  onCopyMention?: ((path: string) => void) | undefined
  mentionLabel?: string | undefined
  copyRelativeLabel?: string | undefined
  copyAbsoluteLabel?: string | undefined
  copyMentionLabel?: string | undefined
  onShowInFolder?: ((path: string) => void) | undefined
  onOpenInEditor?: ((editor: string, path: string) => void) | undefined
  onOpenWithSystemDefault?: ((path: string) => void) | undefined
  editors?: readonly { id: string, label: string }[] | undefined
  showInFolderLabel?: string | undefined
  openWithSystemDefaultLabel?: string | undefined
  onNewFile?: ((parentPath: string) => void) | undefined
  onNewFolder?: ((parentPath: string) => void) | undefined
  onRename?: ((entry: TreeEntry) => void) | undefined
  onDeleteToTrash?: ((entry: TreeEntry) => void) | undefined
  newFileLabel?: string | undefined
  newFolderLabel?: string | undefined
  renameLabel?: string | undefined
  deleteToTrashLabel?: string | undefined
  inlineEdit?: FileTreeInlineEdit | null | undefined
  inlineNamePlaceholder?: string | undefined
  onCommitInlineEdit?: ((name: string) => void | Promise<void>) | undefined
  onCancelInlineEdit?: (() => void) | undefined
  /** Current directory path for this list level (empty string for workspace root). */
  parentPath?: string | undefined
  /** Case-insensitive name filter; empty shows every row. */
  query?: string | undefined
  /** False for nested directory lists so they keep indent. */
  root?: boolean | undefined
  /** Shared by nested lists so a drag started on a child row stays in progress. */
  dragMention?: FileTreeDragMentionController | undefined
  /** Scroll container ref used by the row virtualizer when mounted inside a scrollable panel. */
  scrollElementRef?: RefObject<HTMLElement | null> | undefined
  /** Accessible label for the root tree element. */
  treeLabel?: string | undefined
}

/**
 * Join a parent relative path and a child name with `/`.
 * @param parent - parent relative path, or empty for the workspace root.
 * @param name - entry name.
 * @returns the child relative path.
 */
export function joinRel(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

function parentOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/')
  return slash === -1 ? '' : relativePath.slice(0, slash)
}

function flattenVisibleTree(
  entries: readonly TreeEntry[],
  childrenByPath: Readonly<Record<string, readonly TreeEntry[]>>,
  expanded: ReadonlySet<string>,
  query: string,
  inlineEdit: FileTreeInlineEdit | null | undefined,
  parentPath: string,
): FlattenedTreeRow[] {
  const rows: FlattenedTreeRow[] = []
  const visit = (list: readonly TreeEntry[], parent: string, depth: number): void => {
    if (
      inlineEdit != null
      && (inlineEdit.kind === 'create-file' || inlineEdit.kind === 'create-dir')
      && inlineEdit.parentPath === parent
    ) {
      rows.push({
        kind: 'inline-create',
        key: `create:${inlineEdit.kind}:${inlineEdit.parentPath}`,
        edit: inlineEdit,
        depth,
      })
    }
    const visible = filterEntries(list, query, childrenByPath)
    const setSize = visible.length
    for (const [index, entry] of visible.entries()) {
      rows.push({
        kind: 'entry',
        key: entry.path,
        entry,
        depth,
        level: depth + 1,
        setSize,
        posInSet: index + 1,
        parentPath: parent,
      })
      if (entry.kind === 'directory' && expanded.has(entry.path)) {
        visit(childrenByPath[entry.path] ?? [], entry.path, depth + 1)
      }
    }
  }
  visit(entries, parentPath, 0)
  return rows
}

function InlineNameRow({
  kind,
  directory = kind === 'create-dir',
  initialValue,
  placeholder,
  error,
  onCommit,
  onCancel,
  measureRef,
  dataIndex,
  style,
}: {
  kind: FileTreeInlineEdit['kind']
  directory?: boolean
  initialValue: string
  placeholder?: string | undefined
  error?: string | null | undefined
  onCommit?: ((name: string) => void | Promise<void>) | undefined
  onCancel?: (() => void) | undefined
  measureRef?: ((el: HTMLLIElement | null) => void) | undefined
  dataIndex: number
  style: CSSProperties
}): ReactNode {
  const [draft, setDraft] = useState(initialValue)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const settledRef = useRef(false)

  useEffect(() => {
    const el = inputRef.current
    if (el === null) return
    el.focus()
    if (kind === 'rename' && initialValue !== '') {
      const dot = initialValue.lastIndexOf('.')
      el.setSelectionRange(0, dot > 0 ? dot : initialValue.length)
    } else {
      el.select()
    }
  }, [kind, initialValue])

  const commit = (): void => {
    if (settledRef.current) return
    settledRef.current = true
    void onCommit?.(draft)
  }

  const cancel = (): void => {
    if (settledRef.current) return
    settledRef.current = true
    onCancel?.()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      settledRef.current = false
      void onCommit?.(draft)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }
  }

  return (
    <li
      ref={measureRef}
      role="none"
      data-index={dataIndex}
      className={css.inlineItem}
      data-file-tree-inline-edit={kind}
      style={style}
    >
      <div className={css.inlineRow}>
        <span className={css.twist} aria-hidden="true" />
        {directory
          ? <IconFolderClose16 size={14} className={css.icon} />
          : <FileTypeIcon size={14} path={draft} className={css.fileIcon} />}
        <input
          ref={inputRef}
          type="text"
          className={css.inlineInput}
          value={draft}
          placeholder={placeholder}
          aria-label={placeholder ?? kind}
          onChange={(event) => {
            settledRef.current = false
            setDraft(event.target.value)
          }}
          onKeyDown={onKeyDown}
          onBlur={() => {
            if (draft.trim() === '' || (kind === 'rename' && draft === initialValue)) {
              cancel()
            } else {
              commit()
            }
          }}
        />
      </div>
      {error ? <p className={css.inlineError} role="alert">{error}</p> : null}
    </li>
  )
}

/**
 * Virtualized workspace tree with inline CRUD and context menu actions.
 * Directories expand in place; files call onOpenFile.
 * @param props - entries, expanded dirs, and callbacks.
 * @returns the virtualized tree.
 */
export function FileTree({
  entries,
  childrenByPath,
  expanded,
  onToggle,
  onOpenFile,
  onMention,
  onCopyRelative,
  onCopyAbsolute,
  onCopyMention,
  mentionLabel,
  copyRelativeLabel,
  copyAbsoluteLabel,
  copyMentionLabel,
  onShowInFolder,
  onOpenInEditor,
  onOpenWithSystemDefault,
  editors = [],
  showInFolderLabel,
  openWithSystemDefaultLabel,
  onNewFile,
  onNewFolder,
  onRename,
  onDeleteToTrash,
  newFileLabel,
  newFolderLabel,
  renameLabel,
  deleteToTrashLabel,
  inlineEdit,
  inlineNamePlaceholder,
  onCommitInlineEdit,
  onCancelInlineEdit,
  parentPath = '',
  query = '',
  root = true,
  dragMention: inherited,
  scrollElementRef,
  treeLabel,
}: FileTreeProps): ReactNode {
  const owned = useRef<FileTreeDragMentionController | undefined>(undefined)
  if (inherited === undefined && owned.current === undefined) {
    owned.current = createFileTreeDragMentionController({ deselect: () => {} })
  }
  const dragMention = inherited ?? owned.current!
  const fallbackScrollRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const focusInsideTreeRef = useRef(false)
  const parkingSentinelRef = useRef(false)
  const pendingFocusPathRef = useRef<string | null>(null)
  const [activePath, setActivePath] = useState<string | null>(null)

  const rows = useMemo(
    () => flattenVisibleTree(entries, childrenByPath, expanded, query, inlineEdit, parentPath),
    [entries, childrenByPath, expanded, query, inlineEdit, parentPath],
  )

  const effectiveActivePath = useMemo(() => {
    if (activePath !== null && rows.some(row => row.kind === 'entry' && row.entry.path === activePath)) {
      return activePath
    }
    const first = rows.find(row => row.kind === 'entry')
    return first?.kind === 'entry' ? first.entry.path : null
  }, [activePath, rows])

  const virtualizer = useVirtualizer<HTMLElement, HTMLLIElement>({
    count: rows.length,
    getScrollElement: () => scrollElementRef?.current ?? fallbackScrollRef.current,
    getItemKey: index => rows[index]?.key ?? index,
    estimateSize: () => TREE_ROW_HEIGHT_PX,
    overscan: TREE_VIRTUAL_OVERSCAN,
    initialRect: { width: 320, height: DEFAULT_TREE_VIEWPORT_HEIGHT },
    observeElementRect: (instance, cb) => {
      const element = instance.scrollElement
      if (element === null) return
      const measure = (): void => {
        const rect = element.getBoundingClientRect()
        const height = rect.height > 0 ? rect.height : element.clientHeight
        const width = rect.width > 0 ? rect.width : element.clientWidth
        if (height > 0) {
          cb({ width: Math.round(width || 320), height: Math.round(height) })
        }
      }
      measure()
      const Observer = instance.targetWindow?.ResizeObserver
      if (Observer === undefined) return
      const observer = new Observer(() => { measure() })
      observer.observe(element)
      return () => { observer.disconnect() }
    },
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height
      return height > 0 ? height : TREE_ROW_HEIGHT_PX
    },
  })

  const virtualItems = virtualizer.getVirtualItems()
  const isActiveMounted = effectiveActivePath !== null && virtualItems.some((virtualRow) => {
    const row = rows[virtualRow.index]
    return row?.kind === 'entry' && row.entry.path === effectiveActivePath
  })

  const findTreeItemEl = useCallback((targetPath: string): HTMLElement | null => {
    const list = listRef.current
    if (list === null) return null
    const items = list.querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]')
    for (const item of items) {
      if (item.dataset.itemPath === targetPath) return item
    }
    return null
  }, [])

  const focusRowByPath = useCallback((targetPath: string): void => {
    const targetIndex = rows.findIndex(row => row.kind === 'entry' && row.entry.path === targetPath)
    if (targetIndex === -1) return
    setActivePath(targetPath)
    focusInsideTreeRef.current = true
    virtualizer.scrollToIndex(targetIndex, { align: 'auto' })
    const mountedEl = findTreeItemEl(targetPath)
    if (mountedEl !== null) {
      pendingFocusPathRef.current = null
      mountedEl.focus()
      return
    }
    pendingFocusPathRef.current = targetPath
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (pendingFocusPathRef.current !== targetPath) return
        const el = findTreeItemEl(targetPath)
        if (el !== null) {
          pendingFocusPathRef.current = null
          el.focus()
        }
      })
    }
  }, [findTreeItemEl, rows, virtualizer])

  useLayoutEffect(() => {
    const activeEl = document.activeElement
    const isEditingInlineInput = inlineEdit != null
      || (activeEl instanceof HTMLInputElement && (containerRef.current?.contains(activeEl) ?? false))
    if (isEditingInlineInput) {
      pendingFocusPathRef.current = null
      return
    }

    const pendingPath = pendingFocusPathRef.current
    if (pendingPath !== null) {
      const el = findTreeItemEl(pendingPath)
      if (el !== null) {
        pendingFocusPathRef.current = null
        focusInsideTreeRef.current = true
        el.focus()
        return
      }
    }

    if (
      effectiveActivePath !== null
      && !isActiveMounted
      && focusInsideTreeRef.current
      && (activeEl === null || activeEl === document.body)
    ) {
      const sentinel = sentinelRef.current
      if (sentinel !== null) {
        parkingSentinelRef.current = true
        sentinel.focus({ preventScroll: true })
        parkingSentinelRef.current = false
      }
    }
  }, [effectiveActivePath, findTreeItemEl, inlineEdit, isActiveMounted, virtualItems])

  const handleTreeKeyDown = useCallback((event: KeyboardEvent<HTMLElement>, sourcePath: string | null): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (sourcePath === null) return

    const currentIndex = rows.findIndex(row => row.kind === 'entry' && row.entry.path === sourcePath)
    if (currentIndex === -1) return
    const currentRow = rows[currentIndex]
    if (currentRow?.kind !== 'entry') return

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      for (let i = currentIndex + 1; i < rows.length; i += 1) {
        const candidate = rows[i]
        if (candidate?.kind === 'entry') {
          focusRowByPath(candidate.entry.path)
          return
        }
      }
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      for (let i = currentIndex - 1; i >= 0; i -= 1) {
        const candidate = rows[i]
        if (candidate?.kind === 'entry') {
          focusRowByPath(candidate.entry.path)
          return
        }
      }
      return
    }

    if (event.key === 'Home') {
      event.preventDefault()
      const first = rows.find(row => row.kind === 'entry')
      if (first?.kind === 'entry') focusRowByPath(first.entry.path)
      return
    }

    if (event.key === 'End') {
      event.preventDefault()
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const candidate = rows[i]
        if (candidate?.kind === 'entry') {
          focusRowByPath(candidate.entry.path)
          return
        }
      }
      return
    }

    if (event.key === 'ArrowRight') {
      event.preventDefault()
      if (currentRow.entry.kind !== 'directory') return
      if (!expanded.has(currentRow.entry.path)) {
        onToggle(currentRow.entry.path)
        return
      }
      const next = rows[currentIndex + 1]
      if (next?.kind === 'entry' && next.parentPath === currentRow.entry.path) {
        focusRowByPath(next.entry.path)
      }
      return
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (currentRow.entry.kind === 'directory' && expanded.has(currentRow.entry.path)) {
        onToggle(currentRow.entry.path)
        return
      }
      if (currentRow.parentPath !== '') {
        focusRowByPath(currentRow.parentPath)
      }
      return
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (currentRow.entry.kind === 'file') {
        onOpenFile(currentRow.entry.path)
      } else {
        onToggle(currentRow.entry.path)
      }
    }
  }, [expanded, focusRowByPath, onOpenFile, onToggle, rows])

  const handleContainerFocusCapture = (event: FocusEvent<HTMLDivElement>): void => {
    const target = event.target
    if (target instanceof HTMLInputElement) {
      focusInsideTreeRef.current = false
      return
    }
    if (target instanceof HTMLElement && (target.getAttribute('role') === 'treeitem' || target === sentinelRef.current)) {
      focusInsideTreeRef.current = true
    }
  }

  const handleContainerBlurCapture = (event: FocusEvent<HTMLDivElement>): void => {
    const nextTarget = event.relatedTarget
    if (nextTarget instanceof Node && !(containerRef.current?.contains(nextTarget) ?? false)) {
      focusInsideTreeRef.current = false
    }
  }

  const listNode = (
    <div
      ref={containerRef}
      className={css.treeContainer}
      onFocusCapture={handleContainerFocusCapture}
      onBlurCapture={handleContainerBlurCapture}
    >
      <div
        ref={sentinelRef}
        className={css.treeSentinel}
        data-file-tree-sentinel=""
        tabIndex={effectiveActivePath !== null && !isActiveMounted ? 0 : -1}
        aria-label={treeLabel ?? 'Files'}
        onFocus={() => {
          if (parkingSentinelRef.current) return
          if (effectiveActivePath !== null) {
            focusRowByPath(effectiveActivePath)
          }
        }}
        onKeyDown={(event) => {
          handleTreeKeyDown(event, effectiveActivePath)
        }}
      />
      <ul
        ref={listRef}
        className={css.list}
        role={root ? 'tree' : 'group'}
        aria-label={root ? (treeLabel ?? 'Files') : undefined}
        {...(root ? { 'data-file-tree': true } : {})}
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualItems.map((virtualRow) => {
          const row = rows[virtualRow.index]
          if (row === undefined) return null
          const rowStyle: CSSProperties = {
            transform: `translateY(${virtualRow.start}px)`,
            paddingLeft: row.depth > 0 ? `${row.depth * TREE_INDENT_PX}px` : undefined,
          }
          if (row.kind === 'inline-create') {
            return (
              <InlineNameRow
                key={row.key}
                measureRef={virtualizer.measureElement}
                dataIndex={virtualRow.index}
                style={rowStyle}
                kind={row.edit.kind}
                initialValue={row.edit.initialValue}
                placeholder={inlineNamePlaceholder}
                error={row.edit.error}
                onCommit={onCommitInlineEdit}
                onCancel={onCancelInlineEdit}
              />
            )
          }
          return (
            <TreeNode
              key={row.key}
              measureRef={virtualizer.measureElement}
              dataIndex={virtualRow.index}
              style={rowStyle}
              entry={row.entry}
              level={row.level}
              setSize={row.setSize}
              posInSet={row.posInSet}
              isActive={effectiveActivePath === row.entry.path}
              onActivate={setActivePath}
              onTreeKeyDown={handleTreeKeyDown}
              expanded={expanded}
              onToggle={onToggle}
              onOpenFile={onOpenFile}
              onMention={onMention}
              onCopyRelative={onCopyRelative}
              onCopyAbsolute={onCopyAbsolute}
              onCopyMention={onCopyMention}
              mentionLabel={mentionLabel}
              copyRelativeLabel={copyRelativeLabel}
              copyAbsoluteLabel={copyAbsoluteLabel}
              copyMentionLabel={copyMentionLabel}
              onShowInFolder={onShowInFolder}
              onOpenInEditor={onOpenInEditor}
              onOpenWithSystemDefault={onOpenWithSystemDefault}
              editors={editors}
              showInFolderLabel={showInFolderLabel}
              openWithSystemDefaultLabel={openWithSystemDefaultLabel}
              onNewFile={onNewFile}
              onNewFolder={onNewFolder}
              onRename={onRename}
              onDeleteToTrash={onDeleteToTrash}
              newFileLabel={newFileLabel}
              newFolderLabel={newFolderLabel}
              renameLabel={renameLabel}
              deleteToTrashLabel={deleteToTrashLabel}
              inlineEdit={inlineEdit}
              inlineNamePlaceholder={inlineNamePlaceholder}
              onCommitInlineEdit={onCommitInlineEdit}
              onCancelInlineEdit={onCancelInlineEdit}
              dragMention={dragMention}
            />
          )
        })}
      </ul>
    </div>
  )

  if (scrollElementRef !== undefined) return listNode
  return (
    <div ref={fallbackScrollRef} className={css.scrollFallback}>
      {listNode}
    </div>
  )
}

function TreeNode({
  entry,
  level,
  setSize,
  posInSet,
  isActive,
  onActivate,
  onTreeKeyDown,
  expanded,
  onToggle,
  onOpenFile,
  onMention,
  onCopyRelative,
  onCopyAbsolute,
  onCopyMention,
  mentionLabel,
  copyRelativeLabel,
  copyAbsoluteLabel,
  copyMentionLabel,
  onShowInFolder,
  onOpenInEditor,
  onOpenWithSystemDefault,
  editors,
  showInFolderLabel,
  openWithSystemDefaultLabel,
  onNewFile,
  onNewFolder,
  onRename,
  onDeleteToTrash,
  newFileLabel,
  newFolderLabel,
  renameLabel,
  deleteToTrashLabel,
  inlineEdit,
  inlineNamePlaceholder,
  onCommitInlineEdit,
  onCancelInlineEdit,
  dragMention,
  measureRef,
  dataIndex,
  style,
}: {
  entry: TreeEntry
  level: number
  setSize: number
  posInSet: number
  isActive: boolean
  onActivate: (path: string) => void
  onTreeKeyDown: (event: KeyboardEvent<HTMLElement>, path: string) => void
  expanded: ReadonlySet<string>
  onToggle: (path: string) => void
  onOpenFile: (path: string) => void
  onMention: FileTreeProps['onMention']
  onCopyRelative: FileTreeProps['onCopyRelative']
  onCopyAbsolute: FileTreeProps['onCopyAbsolute']
  onCopyMention: FileTreeProps['onCopyMention']
  mentionLabel: FileTreeProps['mentionLabel']
  copyRelativeLabel: FileTreeProps['copyRelativeLabel']
  copyAbsoluteLabel: FileTreeProps['copyAbsoluteLabel']
  copyMentionLabel: FileTreeProps['copyMentionLabel']
  onShowInFolder: FileTreeProps['onShowInFolder']
  onOpenInEditor: FileTreeProps['onOpenInEditor']
  onOpenWithSystemDefault: FileTreeProps['onOpenWithSystemDefault']
  editors: readonly { id: string, label: string }[]
  showInFolderLabel: FileTreeProps['showInFolderLabel']
  openWithSystemDefaultLabel: FileTreeProps['openWithSystemDefaultLabel']
  onNewFile: FileTreeProps['onNewFile']
  onNewFolder: FileTreeProps['onNewFolder']
  onRename: FileTreeProps['onRename']
  onDeleteToTrash: FileTreeProps['onDeleteToTrash']
  newFileLabel: FileTreeProps['newFileLabel']
  newFolderLabel: FileTreeProps['newFolderLabel']
  renameLabel: FileTreeProps['renameLabel']
  deleteToTrashLabel: FileTreeProps['deleteToTrashLabel']
  inlineEdit: FileTreeProps['inlineEdit']
  inlineNamePlaceholder: FileTreeProps['inlineNamePlaceholder']
  onCommitInlineEdit: FileTreeProps['onCommitInlineEdit']
  onCancelInlineEdit: FileTreeProps['onCancelInlineEdit']
  dragMention: FileTreeDragMentionController
  measureRef: (el: HTMLLIElement | null) => void
  dataIndex: number
  style: CSSProperties
}): ReactNode {
  const [menu, setMenu] = useState<{ x: number; y: number; fromKeyboard: boolean } | null>(null)
  const rowButtonRef = useRef<HTMLButtonElement | null>(null)
  const items: MenuEntry[] = []
  if (onNewFile !== undefined && newFileLabel !== undefined) {
    items.push({ id: 'crud.newFile', label: newFileLabel })
  }
  if (onNewFolder !== undefined && newFolderLabel !== undefined) {
    items.push({ id: 'crud.newFolder', label: newFolderLabel })
  }
  if (onRename !== undefined && renameLabel !== undefined) {
    items.push({ id: 'crud.rename', label: renameLabel })
  }
  if (onDeleteToTrash !== undefined && deleteToTrashLabel !== undefined) {
    items.push({ id: 'crud.deleteToTrash', label: deleteToTrashLabel })
  }
  if (onCopyMention !== undefined && copyMentionLabel !== undefined) {
    items.push({ id: 'copy.mention', label: copyMentionLabel })
  }
  if (onCopyRelative !== undefined && copyRelativeLabel !== undefined) {
    items.push({ id: 'relative', label: copyRelativeLabel })
  }
  if (onCopyAbsolute !== undefined && copyAbsoluteLabel !== undefined) {
    items.push({ id: 'absolute', label: copyAbsoluteLabel })
  }
  if (onShowInFolder !== undefined && showInFolderLabel !== undefined) {
    items.push({ id: 'open.folder', label: showInFolderLabel })
  }
  if (entry.kind === 'file') {
    for (const editor of editors) {
      items.push({ id: `editor.${editor.id}`, label: editor.label })
    }
    if (onOpenWithSystemDefault !== undefined && openWithSystemDefaultLabel !== undefined) {
      items.push({ id: 'open.system', label: openWithSystemDefaultLabel })
    }
  }

  const onContext = (event: MouseEvent) => {
    if (items.length === 0) return
    event.preventDefault()
    onActivate(entry.path)
    setMenu({ x: event.clientX, y: event.clientY, fromKeyboard: false })
  }

  const onRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (
      items.length > 0
      && !event.nativeEvent.isComposing
      && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
    ) {
      event.preventDefault()
      event.stopPropagation()
      onActivate(entry.path)
      const rect = event.currentTarget.getBoundingClientRect()
      setMenu({
        x: Math.round(rect.left + Math.min(rect.width / 2, 24)),
        y: Math.round(rect.bottom),
        fromKeyboard: true,
      })
      return
    }
    onTreeKeyDown(event, entry.path)
  }

  const isRenaming = inlineEdit?.kind === 'rename' && inlineEdit.targetPath === entry.path
  if (isRenaming) {
    return (
      <InlineNameRow
        key={`rename:${entry.path}`}
        measureRef={measureRef}
        dataIndex={dataIndex}
        style={style}
        kind="rename"
        directory={entry.kind === 'directory'}
        initialValue={inlineEdit.initialValue}
        placeholder={inlineNamePlaceholder}
        error={inlineEdit.error}
        onCommit={onCommitInlineEdit}
        onCancel={onCancelInlineEdit}
      />
    )
  }

  const isExpanded = entry.kind === 'directory' && expanded.has(entry.path)
  const row = (
    <button
      ref={rowButtonRef}
      type="button"
      role="treeitem"
      tabIndex={isActive ? 0 : -1}
      className={css.row}
      draggable={entry.kind === 'file'}
      data-item-path={entry.path}
      aria-level={level}
      aria-setsize={setSize}
      aria-posinset={posInSet}
      aria-selected={isActive}
      aria-expanded={entry.kind === 'directory' ? isExpanded : undefined}
      onFocus={() => { onActivate(entry.path) }}
      onKeyDown={onRowKeyDown}
      onClick={() => {
        onActivate(entry.path)
        if (entry.kind === 'file') {
          if (dragMention.isDragInProgress()) return
          onOpenFile(entry.path)
          return
        }
        onToggle(entry.path)
      }}
      onContextMenu={onContext}
      onDragStart={(event) => {
        dragMention.handleDragStart({
          dataTransfer: event.dataTransfer,
          composedPath: () => event.nativeEvent.composedPath(),
        })
      }}
      onDragEnd={() => {
        dragMention.handleDragEnd()
      }}
    >
      {entry.kind === 'directory' ? (
        <IconChevronRightOutline14
          size={12}
          className={clsx(css.twist, isExpanded && css.twistOpen)}
        />
      ) : (
        <span className={css.twist} aria-hidden="true" />
      )}
      {entry.kind === 'directory'
        ? (isExpanded
          ? <IconFolderOpen16 size={14} className={css.icon} />
          : <IconFolderClose16 size={14} className={css.icon} />)
        : <FileTypeIcon size={14} path={entry.name} className={css.fileIcon} />}
      <span className={css.name}>{entry.name}</span>
    </button>
  )

  const mention = entry.kind === 'file' && onMention !== undefined && mentionLabel !== undefined ? (
    <button
      type="button"
      tabIndex={isActive ? 0 : -1}
      className={css.mention}
      aria-label={mentionLabel}
      onClick={(event) => {
        event.stopPropagation()
        onMention(entry.path)
      }}
    >
      @
    </button>
  ) : null

  const createParent = entry.kind === 'directory' ? entry.path : parentOf(entry.path)

  const menuNode = menu !== null && items.length > 0 ? (
    <Menu
      open
      portal
      compact
      autoFocus={menu.fromKeyboard}
      returnFocus={() => rowButtonRef.current}
      getAnchorRect={() => new DOMRect(menu.x, menu.y, 0, 0)}
      items={items}
      onSelect={(id) => {
        setMenu(null)
        if (id === 'crud.newFile') {
          onNewFile?.(createParent)
          return
        }
        if (id === 'crud.newFolder') {
          onNewFolder?.(createParent)
          return
        }
        if (id === 'crud.rename') {
          onRename?.(entry)
          return
        }
        if (id === 'crud.deleteToTrash') {
          onDeleteToTrash?.(entry)
          return
        }
        if (id === 'copy.mention') {
          onCopyMention?.(entry.path)
          return
        }
        if (id === 'relative') {
          onCopyRelative?.(entry.path)
          return
        }
        if (id === 'open.folder') {
          onShowInFolder?.(entry.path)
          return
        }
        if (id === 'open.system') {
          onOpenWithSystemDefault?.(entry.path)
          return
        }
        if (id.startsWith('editor.')) {
          onOpenInEditor?.(id.slice('editor.'.length), entry.path)
          return
        }
        /* v8 ignore next -- Menu only emits the declared item ids. */
        if (id !== 'absolute') return
        onCopyAbsolute?.(entry.path)
      }}
      onClose={() => {
        setMenu(null)
        rowButtonRef.current?.focus()
      }}
      anchor={<span className={css.contextAnchor} />}
    />
  ) : null

  return (
    <li
      ref={measureRef}
      role="none"
      data-index={dataIndex}
      className={css.item}
      style={style}
    >
      {row}
      {mention}
      {menuNode}
    </li>
  )
}
