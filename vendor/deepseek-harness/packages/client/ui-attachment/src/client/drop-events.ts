/** Document drag-and-drop listeners shared at module level across mounted attachment views. */
import { FILE_DRAG_TOKEN_TYPE } from '@deepseek-ai/dsh-util-file-drag'
import type { ComposerAttachmentsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Members of a drop that are directories. The `File` a directory drop yields
 * is indistinguishable from an empty file, so the entry API is the only
 * source of that fact; browsers without it report no directories.
 */
function droppedDirectories(dataTransfer: DataTransfer, files: readonly File[]): ReadonlySet<File> {
  const directories = new Set<File>()
  let fileIndex = 0
  for (const item of dataTransfer.items) {
    if (item.kind !== 'file') continue
    const file = files[fileIndex++]
    if (typeof item.webkitGetAsEntry !== 'function') continue
    if (item.webkitGetAsEntry()?.isDirectory !== true) continue
    if (file !== undefined) directories.add(file)
  }
  return directories
}

interface DropEventBinding {
  readonly canAcceptDrop: ComposerAttachmentsProps['canAcceptDrop']
  readonly onAddFiles: ComposerAttachmentsProps['onAddFiles']
  readonly dragDepth: { current: number }
  readonly setDragActive: (active: boolean) => void
  readonly readFileDrag: (transfer: DataTransfer) => File | undefined
}

const bindings = new Set<DropEventBinding>()
let boundDocument: Document | undefined
let boundWindow: Window | undefined

function fileTransfer(event: globalThis.DragEvent): DataTransfer | null {
  const dataTransfer = event.dataTransfer
  if (dataTransfer === null || (!dataTransfer.types.includes('Files') && !dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE))) return null
  if (dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE)
    && (!(event.target instanceof Element) || event.target.closest('[data-composer-card]') === null)) return null
  return dataTransfer
}

function resetBinding(binding: DropEventBinding): void {
  binding.dragDepth.current = 0
  binding.setDragActive(false)
}

function onDragEnter(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null) return
  event.preventDefault()
  const showOverlay = !dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE)
  for (const binding of [...bindings]) {
    binding.dragDepth.current += 1
    if (showOverlay) binding.setDragActive(true)
  }
}

function onDragOver(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null) return
  event.preventDefault()
  for (const binding of [...bindings]) {
    dataTransfer.dropEffect = binding.canAcceptDrop ? 'copy' : 'none'
  }
}

function onDragLeave(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  if (fileTransfer(event) === null) return
  const leftViewport = event.clientX <= 0 || event.clientY <= 0
    || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight
  const leftDocument = (event.target === document.documentElement || event.target === document.body) && leftViewport
  for (const binding of [...bindings]) {
    binding.dragDepth.current = Math.max(0, binding.dragDepth.current - 1)
    if (binding.dragDepth.current === 0) binding.setDragActive(false)
    if (leftDocument) resetBinding(binding)
  }
}

function onDrop(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null) return
  event.preventDefault()
  for (const binding of [...bindings]) {
    resetBinding(binding)
    if (binding.canAcceptDrop) {
      const image = dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE) ? binding.readFileDrag(dataTransfer) : undefined
      const files = image === undefined ? [...dataTransfer.files] : [image]
      if (files.length > 0) binding.onAddFiles(files, droppedDirectories(dataTransfer, files))
    }
  }
}

function onDragEnd(): void {
  for (const binding of [...bindings]) resetBinding(binding)
}

function ensureInstalled(): void {
  if (typeof document !== 'undefined' && boundDocument !== document) {
    boundDocument?.removeEventListener('dragenter', onDragEnter)
    boundDocument?.removeEventListener('dragover', onDragOver)
    boundDocument?.removeEventListener('dragleave', onDragLeave)
    boundDocument?.removeEventListener('drop', onDrop)
    document.addEventListener('dragenter', onDragEnter)
    document.addEventListener('dragover', onDragOver)
    document.addEventListener('dragleave', onDragLeave)
    document.addEventListener('drop', onDrop)
    boundDocument = document
  }
  if (typeof window !== 'undefined' && boundWindow !== window) {
    boundWindow?.removeEventListener('dragend', onDragEnd)
    window.addEventListener('dragend', onDragEnd)
    boundWindow = window
  }
}

/**
 * Install one attachment view's file-drop listeners through the shared module-level
 * document/window listeners so session remounts do not churn DOM listeners.
 * @param canAcceptDrop - whether this view accepts the dropped files.
 * @param onAddFiles - attachment intake callback.
 * @param dragDepth - the view's retained nested-drag counter.
 * @param setDragActive - publish whether a file drag is active.
 * @param readFileDrag - resolve an original image retained by this application during a browser drag.
 * @returns cleanup for exactly this view's registration.
 */
export function installDocumentDropEvents(
  canAcceptDrop: ComposerAttachmentsProps['canAcceptDrop'],
  onAddFiles: ComposerAttachmentsProps['onAddFiles'],
  dragDepth: { current: number },
  setDragActive: (active: boolean) => void,
  readFileDrag: (transfer: DataTransfer) => File | undefined,
): () => void {
  ensureInstalled()
  const binding: DropEventBinding = {
    canAcceptDrop,
    onAddFiles,
    dragDepth,
    setDragActive,
    readFileDrag,
  }
  bindings.add(binding)
  return () => {
    bindings.delete(binding)
  }
}
