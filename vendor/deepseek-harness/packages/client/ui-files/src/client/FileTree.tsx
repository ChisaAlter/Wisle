import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconChevronRightOutline14,
  IconCodeOutline16,
  IconFolderClose16,
  IconFolderOpen16,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import { createFileTreeDragMentionController, type FileTreeDragMentionController } from './fileTreeDragMention.ts'
import { filterEntries } from './filter.ts'
import type { DirEntry } from './shell.ts'
import css from './FileTree.module.css'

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

function InlineNameRow({
  kind,
  initialValue,
  placeholder,
  error,
  onCommit,
  onCancel,
}: {
  kind: FileTreeInlineEdit['kind']
  initialValue: string
  placeholder?: string | undefined
  error?: string | null | undefined
  onCommit?: ((name: string) => void | Promise<void>) | undefined
  onCancel?: (() => void) | undefined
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
    <li className={css.inlineItem} data-file-tree-inline-edit={kind}>
      <div className={css.inlineRow}>
        <span className={css.twist} aria-hidden="true" />
        {kind === 'create-dir'
          ? <IconFolderClose16 size={14} className={css.icon} />
          : <IconCodeOutline16 size={14} className={css.icon} />}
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
 * Workspace tree with inline CRUD and context menu actions. Directories expand in place; files call onOpenFile.
 * @param props - entries, expanded dirs, and callbacks.
 * @returns the tree.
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
}: FileTreeProps): ReactNode {
  const owned = useRef<FileTreeDragMentionController | undefined>(undefined)
  if (inherited === undefined && owned.current === undefined) {
    owned.current = createFileTreeDragMentionController({ deselect: () => {} })
  }
  const dragMention = inherited ?? owned.current!
  const visible = filterEntries(entries, query, childrenByPath)
  const showCreateHere = inlineEdit != null
    && (inlineEdit.kind === 'create-file' || inlineEdit.kind === 'create-dir')
    && inlineEdit.parentPath === parentPath
  return (
    <ul className={css.list} {...(root ? { 'data-file-tree': true } : {})}>
      {showCreateHere ? (
        <InlineNameRow
          key={`create:${inlineEdit.kind}:${inlineEdit.parentPath}`}
          kind={inlineEdit.kind}
          initialValue={inlineEdit.initialValue}
          placeholder={inlineNamePlaceholder}
          error={inlineEdit.error}
          onCommit={onCommitInlineEdit}
          onCancel={onCancelInlineEdit}
        />
      ) : null}
      {visible.map(entry => (
        <TreeNode
          key={entry.path}
          entry={entry}
          childrenByPath={childrenByPath}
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
          query={query}
          dragMention={dragMention}
        />
      ))}
    </ul>
  )
}

function TreeNode({
  entry,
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
  query,
  dragMention,
}: {
  entry: TreeEntry
  childrenByPath: FileTreeProps['childrenByPath']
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
  query: string
  dragMention: FileTreeDragMentionController
}): ReactNode {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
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
    setMenu({ x: event.clientX, y: event.clientY })
  }

  const isRenaming = inlineEdit?.kind === 'rename' && inlineEdit.targetPath === entry.path
  if (isRenaming) {
    return (
      <InlineNameRow
        key={`rename:${entry.path}`}
        kind="rename"
        initialValue={inlineEdit.initialValue}
        placeholder={inlineNamePlaceholder}
        error={inlineEdit.error}
        onCommit={onCommitInlineEdit}
        onCancel={onCancelInlineEdit}
      />
    )
  }

  const row = (
    <button
      type="button"
      className={css.row}
      draggable={entry.kind === 'file'}
      data-item-path={entry.path}
      aria-expanded={entry.kind === 'directory' ? expanded.has(entry.path) : undefined}
      onClick={() => {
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
          className={clsx(css.twist, expanded.has(entry.path) && css.twistOpen)}
        />
      ) : (
        <span className={css.twist} aria-hidden="true" />
      )}
      {entry.kind === 'directory'
        ? (expanded.has(entry.path)
          ? <IconFolderOpen16 size={14} className={css.icon} />
          : <IconFolderClose16 size={14} className={css.icon} />)
        : <IconCodeOutline16 size={14} className={css.icon} />}
      <span className={css.name}>{entry.name}</span>
    </button>
  )

  const mention = entry.kind === 'file' && onMention !== undefined && mentionLabel !== undefined ? (
    <button
      type="button"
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
      onClose={() => { setMenu(null) }}
      anchor={<span className={css.contextAnchor} />}
    />
  ) : null

  if (entry.kind === 'file') {
    return (
      <li className={css.item}>
        {row}
        {mention}
        {menuNode}
      </li>
    )
  }
  const open = expanded.has(entry.path)
  const children = childrenByPath[entry.path] ?? []
  return (
    <li className={css.item}>
      {row}
      {menuNode}
      {open ? (
        <FileTree
          entries={children}
          childrenByPath={childrenByPath}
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
          parentPath={entry.path}
          query={query}
          root={false}
          dragMention={dragMention}
        />
      ) : null}
    </li>
  )
}
