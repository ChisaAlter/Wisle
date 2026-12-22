/**
 * Resident Lexical editor host owned by a single ComposerSurface (`InputBar`).
 *
 * Keeps ONE LexicalEditor and ONE bound contenteditable root DOM element alive
 * across all session switches (0 `setRootElement(null) -> setRootElement(el)`
 * churn). Switching sessions runs a strict single-writer handoff transaction:
 *   1. Settle any active IME composition before cutover.
 *   2. Capture session A's EditorState, selection, history stack, and chip ids.
 *   3. Revoke session A's active editor delegation.
 *   4. Atomically install session B's EditorState, selection, and history stack.
 *   5. Bind session B as the sole command/update delegate.
 */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { EditorState, LexicalEditor, NodeKey, SerializedEditorState } from 'lexical'
import {
  $createParagraphNode, $getRoot, $getSelection, $isParagraphNode, $setCompositionKey, $setSelection,
  HISTORY_MERGE_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG,
} from 'lexical'
import type { HistoryState } from '@lexical/history'
import type { QuoteNodeLabels } from './QuoteNode.tsx'
import type { ReferenceInsert } from '../../contract/draft-editor.ts'
import { DraftEditorRuntime } from './runtime.ts'
import type { EditorProjection } from './projection.ts'

type Lexicon = ReadonlyMap<'/' | '@', readonly string[]>

/** Snapshot of one session's editor state saved on resident detach. */
export interface ResidentSessionSnapshot {
  /** Resident-created EditorState for O(1) swap when re-entering with no detached mutations. */
  readonly editorState: EditorState
  /** Portable JSON representation used to sync the session's headless runtime. */
  readonly serialized: SerializedEditorState
  /** Isolated undo/redo history stack owned by this session. */
  readonly history: HistoryState
  /** Stable occurrence ids preserved across detach/attach cycles. */
  readonly occurrenceIds: Map<NodeKey, number>
  readonly occurrenceSeq: number
  /** Session content revision when this snapshot was captured. */
  readonly rev: number
}

/** Contract implemented by a SessionInputShell that can borrow a ResidentComposerEditor. */
export interface ResidentEditorSessionDelegate {
  /** Monotonic content revision of the session's draft. */
  readonly contentRevision: number
  /** Called on every committed editor update while this session owns the resident editor. */
  onResidentUpdate(): void
  quoteLabels(): QuoteNodeLabels
  openReference(source: string | undefined, reference: Pick<ReferenceInsert, 'ref' | 'appearance'>): boolean
  lexiconSnapshot(): Lexicon
  resolveLexiconSource(): ObservableSnapshot<Lexicon> | undefined
  commandsAllowed(): boolean
  /** Export current headless state as JSON when no fresh resident snapshot exists. */
  exportSerializedState(): SerializedEditorState
  /** Sync detached snapshot back into the session's headless runtime. */
  importDetachedSnapshot(snapshot: ResidentSessionSnapshot): void
  /** Called right before another session takes ownership of the resident editor. */
  revokeResidentBinding(host: ResidentComposerEditor): void
  /** Called right after this session's state has been installed into the resident editor. */
  activateResidentBinding(host: ResidentComposerEditor): void
}

const EMPTY_LEXICON: Lexicon = new Map()
const DEFAULT_QUOTE_LABELS: QuoteNodeLabels = { remove: '' }

/** O(1) check for an empty single-paragraph serialized Lexical state. */
function isSerializedEmpty(serialized: SerializedEditorState): boolean {
  const children = serialized.root?.children
  if (!Array.isArray(children) || children.length === 0) return true
  if (children.length > 1) return false
  const first = children[0] as { type?: unknown; children?: unknown } | undefined
  return first?.type === 'paragraph' && Array.isArray(first.children) && first.children.length === 0
}

/**
 * Per-surface resident Lexical editor host.
 * Created once when `InputBar` mounts and disposed only when `InputBar` unmounts.
 */
export class ResidentComposerEditor {
  readonly runtime: DraftEditorRuntime
  private readonly unregister: () => void
  private readonly savedBySession = new WeakMap<ResidentEditorSessionDelegate, ResidentSessionSnapshot>()
  /** Tracks delegates whose last known state is empty at a specific contentRevision (0-cost detach/re-attach). */
  private readonly emptyRevBySession = new WeakMap<ResidentEditorSessionDelegate, number>()
  private active: ResidentEditorSessionDelegate | undefined
  private switching = false
  private disposed = false
  private pendingSelectionFrame: number | null = null

  constructor() {
    this.runtime = new DraftEditorRuntime({
      onUpdate: () => {
        if (this.switching || this.disposed) return
        this.active?.onResidentUpdate()
      },
      quoteLabels: () => this.active?.quoteLabels() ?? DEFAULT_QUOTE_LABELS,
      openReference: (source, reference) => this.active?.openReference(source, reference) ?? false,
      lexicon: () => this.active?.lexiconSnapshot() ?? EMPTY_LEXICON,
      resolveLexicon: () => this.active?.resolveLexiconSource(),
      commandsAllowed: () => this.active?.commandsAllowed() ?? true,
    })
    this.unregister = this.runtime.register()
  }

  /** The single resident LexicalEditor instance bound to this surface's contenteditable root. */
  get editor(): LexicalEditor {
    return this.runtime.editor
  }

  /** The session delegate currently bound to this resident editor, if any. */
  get currentDelegate(): ResidentEditorSessionDelegate | undefined {
    return this.active
  }

  /** Latest projection from the resident runtime. */
  get projection(): EditorProjection {
    return this.runtime.projection
  }

  /**
   * Atomically switch the resident editor from its previous session delegate to
   * `next` without detaching `rootElement` or reinstalling listeners.
   */
  bind(next: ResidentEditorSessionDelegate | undefined): void {
    if (this.disposed || this.active === next) return
    const prev = this.active

    this.cancelPendingSelectionRestore()

    // Step 1: Settle any active IME composition while `prev` is still active so
    // any committed text lands in `prev` and never leaks into `next`.
    this.settleCompositionBeforeSwitch()

    this.switching = true
    this.runtime.setSuppressDomSelection(true)
    try {
      // Step 2: Capture `prev`'s EditorState, selection, history, and occurrence map,
      // then revoke `prev`'s command/write eligibility on this resident editor.
      // Fast path: when the editor is still empty and `prev` was already known
      // empty at this contentRevision, skip toJSON() + importDetachedSnapshot().
      if (prev !== undefined) {
        const currentEmpty = this.isStateEmpty(this.editor.getEditorState())
        if (currentEmpty && this.emptyRevBySession.get(prev) === prev.contentRevision) {
          prev.revokeResidentBinding(this)
        } else {
          const snapshot = this.captureSnapshot(prev)
          this.savedBySession.set(prev, snapshot)
          if (currentEmpty) this.emptyRevBySession.set(prev, prev.contentRevision)
          else this.emptyRevBySession.delete(prev)
          prev.revokeResidentBinding(this)
          prev.importDetachedSnapshot(snapshot)
        }
      }

      this.active = next

      // Step 3: Load `next`'s state in a single transaction, or clear to empty for inert/absent.
      if (next === undefined) {
        this.clearToEmpty()
        this.runtime.refreshLexiconSubscription()
        return
      }

      const cached = this.savedBySession.get(next)
      if (this.emptyRevBySession.get(next) === next.contentRevision) {
        this.clearToEmpty()
        if (cached !== undefined) {
          this.runtime.replaceHistoryState(cached.history)
          this.runtime.restoreOccurrenceMap(cached.occurrenceIds, cached.occurrenceSeq)
        }
      } else if (cached !== undefined && cached.rev === next.contentRevision) {
        this.restoreSnapshot(cached)
        if (this.isStateEmpty(cached.editorState)) {
          this.emptyRevBySession.set(next, next.contentRevision)
        } else {
          this.emptyRevBySession.delete(next)
        }
      } else {
        const serialized = next.exportSerializedState()
        if (isSerializedEmpty(serialized)) {
          this.clearToEmpty()
          this.emptyRevBySession.set(next, next.contentRevision)
        } else {
          const parsed = this.editor.parseEditorState(serialized)
          if (parsed.isEmpty()) {
            this.clearToEmpty()
            this.emptyRevBySession.set(next, next.contentRevision)
          } else {
            this.installEditorStateSilently(parsed)
            this.emptyRevBySession.delete(next)
          }
        }
        this.runtime.replaceHistoryState(cached?.history ?? { current: null, undoStack: [], redoStack: [] })
        if (cached !== undefined) {
          this.runtime.restoreOccurrenceMap(cached.occurrenceIds, cached.occurrenceSeq)
        }
      }

      this.runtime.refreshProjection()
      this.runtime.refreshLexiconSubscription()

      // Step 4: Activate `next`'s command/write eligibility on this resident editor.
      next.activateResidentBinding(this)

      // DOM selection sync was skipped during the swap to avoid forced layout
      // (Lexical's updateDOMSelection -> scrollIntoViewIfNeeded -> getBoundingClientRect).
      // When the editor is already focused, restore the retained selection on the
      // next animation frame without scrolling; otherwise arm focus-time restore.
      const root = this.editor.getRootElement()
      if (root !== null && root.contains(root.ownerDocument.activeElement)) {
        this.scheduleSelectionRestore(next)
      } else {
        this.runtime.markSelectionRestorePending()
      }
    } finally {
      this.runtime.setSuppressDomSelection(false)
      this.switching = false
    }
  }

  /** Settle active IME composition before switching sessions so candidate text cannot bleed into B. */
  private settleCompositionBeforeSwitch(): void {
    const root = this.editor.getRootElement()
    const composing = this.editor.isComposing() || root?.hasAttribute('data-composer-composing') === true
    if (!composing) return
    if (root !== null) {
      root.removeAttribute('data-composer-composing')
      // Blurring while an OS IME composition is active forces Chromium/Electron
      // to end the composition session cleanly before the next session loads.
      if (root.ownerDocument.activeElement === root) {
        root.blur()
      }
    }
    if (this.editor.isComposing()) {
      this.editor.update(() => {
        $setCompositionKey(null)
      }, { discrete: true, tag: [HISTORY_MERGE_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG] })
    }
  }

  private captureSnapshot(delegate: ResidentEditorSessionDelegate): ResidentSessionSnapshot {
    const editorState = this.editor.getEditorState()
    const serialized = editorState.toJSON()
    const history = this.runtime.snapshotHistoryState()
    const { ids, seq } = this.runtime.snapshotOccurrenceMap()
    return {
      editorState,
      serialized,
      history,
      occurrenceIds: ids,
      occurrenceSeq: seq,
      rev: delegate.contentRevision,
    }
  }

  private restoreSnapshot(snapshot: ResidentSessionSnapshot): void {
    this.installEditorStateSilently(snapshot.editorState)
    this.runtime.replaceHistoryState(snapshot.history)
    this.runtime.restoreOccurrenceMap(snapshot.occurrenceIds, snapshot.occurrenceSeq)
  }

  private isStateEmpty(state: EditorState): boolean {
    return state.read(() => {
      const root = $getRoot()
      if (root.getChildrenSize() === 0) return true
      if (root.getChildrenSize() > 1) return false
      const first = root.getFirstChild()
      return $isParagraphNode(first) && first.getChildrenSize() === 0
    })
  }

  /**
   * Install an EditorState without syncing DOM selection or calling
   * scrollIntoViewIfNeeded (which forces layout via getBoundingClientRect).
   * Call `setEditorState` directly (never nested inside `editor.update`, which
   * flushes and resets `_updateTags` before applying the state). History is
   * replaced immediately afterwards via `replaceHistoryState`.
   */
  private installEditorStateSilently(state: EditorState): void {
    if (this.isStateEmpty(state) && this.isStateEmpty(this.editor.getEditorState())) return
    this.editor.setEditorState(state, { tag: SKIP_DOM_SELECTION_TAG })
  }

  private clearToEmpty(): void {
    if (!this.isStateEmpty(this.editor.getEditorState())) {
      this.editor.update(() => {
        const root = $getRoot()
        root.clear()
        root.append($createParagraphNode())
      }, { discrete: true, tag: [HISTORY_MERGE_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG] })
    }
    this.runtime.replaceHistoryState({ current: null, undoStack: [], redoStack: [] })
    this.runtime.refreshProjection()
  }

  private cancelPendingSelectionRestore(): void {
    if (this.pendingSelectionFrame !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.pendingSelectionFrame)
      this.pendingSelectionFrame = null
    }
  }

  private scheduleSelectionRestore(expected: ResidentEditorSessionDelegate): void {
    if (typeof requestAnimationFrame !== 'function') return
    this.pendingSelectionFrame = requestAnimationFrame(() => {
      this.pendingSelectionFrame = null
      if (this.disposed || this.active !== expected) return
      const root = this.editor.getRootElement()
      if (root === null || !root.contains(root.ownerDocument.activeElement)) return
      this.editor.update(() => {
        const selection = $getSelection()
        if (selection !== null) $setSelection(selection.clone())
      }, { discrete: true, tag: [HISTORY_MERGE_TAG, SKIP_SCROLL_INTO_VIEW_TAG] })
    })
  }

  /** Detach active session and release the resident editor on surface unmount. */
  dispose(): void {
    if (this.disposed) return
    this.cancelPendingSelectionRestore()
    this.bind(undefined)
    this.disposed = true
    this.unregister()
  }
}
