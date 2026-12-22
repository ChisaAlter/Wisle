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
  readonly getHostElement?: () => Element | null
  readonly getCanAcceptDrop?: () => boolean
}

const bindings = new Set<DropEventBinding>()
let boundDocument: Document | undefined
let boundWindow: Window | undefined

function fileTransfer(event: globalThis.DragEvent): DataTransfer | null {
  const dataTransfer = event.dataTransfer
  if (dataTransfer == null || (!dataTransfer.types.includes('Files') && !dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE))) return null
  if (dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE)
    && (event.target as Partial<Element> | null)?.closest?.('[data-composer-card]') == null) return null
  return dataTransfer
}

function resetBinding(binding: DropEventBinding): void {
  binding.dragDepth.current = 0
  binding.setDragActive(false)
}

function resetActiveBindings(): void {
  for (const binding of [...bindings]) {
    if (binding.dragDepth.current > 0) resetBinding(binding)
  }
}

function guardModal(event: globalThis.DragEvent, dataTransfer: DataTransfer): boolean {
  if (document.querySelector('[role="dialog"][aria-modal="true"]') === null) return false
  resetActiveBindings()
  if (event.type === 'dragleave') return true
  if (event.type === 'dragover' && !event.defaultPrevented) dataTransfer.dropEffect = 'none'
  event.preventDefault()
  return true
}

function acceptsDrop(binding: DropEventBinding): boolean {
  return binding.getCanAcceptDrop ? binding.getCanAcceptDrop() : binding.canAcceptDrop
}

function isBindingEligible(binding: DropEventBinding): boolean {
  if (!binding.getHostElement) return true
  const host = binding.getHostElement()
  return host !== null
    && host.isConnected
    && host.closest('[hidden], [inert], [aria-hidden="true"]') === null
}

function findContainingBinding(
  eligible: readonly DropEventBinding[],
  node: Node,
): DropEventBinding | undefined {
  let best: DropEventBinding | undefined
  let bestContainer: Element | null = null
  for (const binding of eligible) {
    const host = binding.getHostElement?.() ?? null
    if (host === null) continue
    const card = host.closest('[data-composer-card]')
    const container = card !== null && card.contains(node)
      ? card
      : host.contains(node) ? host : null
    if (container === null) continue
    if (
      bestContainer === null
      || bestContainer === container
      || bestContainer.contains(container)
    ) {
      best = binding
      bestContainer = container
    }
  }
  return best
}

function resolveTargetBinding(event: globalThis.DragEvent): DropEventBinding | undefined {
  const eligible = [...bindings].filter(isBindingEligible)
  if (eligible.length === 0) return undefined
  if (typeof Node !== 'undefined' && event.target instanceof Node) {
    const byTarget = findContainingBinding(eligible, event.target)
    if (byTarget !== undefined) return byTarget
  }
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null
  if (typeof Node !== 'undefined' && activeElement instanceof Node) {
    const byFocus = findContainingBinding(eligible, activeElement)
    if (byFocus !== undefined) return byFocus
  }
  return eligible.at(-1)
}

function onDragEnter(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null || guardModal(event, dataTransfer)) return
  const target = resolveTargetBinding(event)
  if (target === undefined) {
    resetActiveBindings()
    return
  }
  event.preventDefault()
  for (const binding of [...bindings]) {
    if (binding !== target && binding.dragDepth.current > 0) resetBinding(binding)
  }
  target.dragDepth.current += 1
  if (!dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE)) {
    target.setDragActive(true)
  }
}

function onDragOver(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null || guardModal(event, dataTransfer)) return
  const target = resolveTargetBinding(event)
  if (target === undefined) return
  event.preventDefault()
  dataTransfer.dropEffect = acceptsDrop(target) ? 'copy' : 'none'
}

function onDragLeave(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null || guardModal(event, dataTransfer)) return
  const leftViewport = event.clientX <= 0 || event.clientY <= 0
    || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight
  const leftDocument = (event.target === document.documentElement || event.target === document.body) && leftViewport
  if (leftDocument) {
    resetActiveBindings()
    return
  }
  const target = resolveTargetBinding(event)
  if (target !== undefined && target.dragDepth.current > 0) {
    target.dragDepth.current -= 1
    if (target.dragDepth.current === 0) target.setDragActive(false)
  }
}

function onDrop(event: globalThis.DragEvent): void {
  if (bindings.size === 0) return
  const dataTransfer = fileTransfer(event)
  if (dataTransfer === null || guardModal(event, dataTransfer)) return
  const target = resolveTargetBinding(event)
  if (target === undefined) return
  event.preventDefault()
  resetActiveBindings()
  if (acceptsDrop(target)) {
    const image = dataTransfer.types.includes(FILE_DRAG_TOKEN_TYPE) ? target.readFileDrag(dataTransfer) : undefined
    const files = image === undefined ? [...dataTransfer.files] : [image]
    if (files.length > 0) target.onAddFiles(files, droppedDirectories(dataTransfer, files))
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
 * Install one attachment view's file-drop listeners. Modal dialogs keep file drops
 * with local handlers; unclaimed drops cannot attach behind them or open in the browser.
 * @param canAcceptDrop - whether this view accepts the dropped files.
 * @param onAddFiles - attachment intake callback.
 * @param dragDepth - the view's retained nested-drag counter.
 * @param setDragActive - publish whether a file drag is active.
 * @param readFileDrag - resolve an original image retained by this application during a browser drag.
 * @param options - optional host element and dynamic acceptance resolvers.
 * @returns cleanup for exactly this view's registration.
 */
export function installDocumentDropEvents(
  canAcceptDrop: ComposerAttachmentsProps['canAcceptDrop'],
  onAddFiles: ComposerAttachmentsProps['onAddFiles'],
  dragDepth: { current: number },
  setDragActive: (active: boolean) => void,
  readFileDrag: (transfer: DataTransfer) => File | undefined,
  options?: {
    readonly getHostElement?: () => Element | null
    readonly getCanAcceptDrop?: () => boolean
  },
): () => void {
  ensureInstalled()
  const binding: DropEventBinding = {
    canAcceptDrop,
    onAddFiles,
    dragDepth,
    setDragActive,
    readFileDrag,
    ...(options?.getHostElement ? { getHostElement: options.getHostElement } : {}),
    ...(options?.getCanAcceptDrop ? { getCanAcceptDrop: options.getCanAcceptDrop } : {}),
  }
  bindings.add(binding)
  return () => {
    bindings.delete(binding)
  }
}
